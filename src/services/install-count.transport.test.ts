import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import {
  COLLECTOR,
  installRoot,
  NODE_MAJOR,
  opted,
  stateDir,
  VERSION,
} from '../test-support/install-count-fixtures.js';
import type { recordInstall } from './install-count.js';

/** Real time for the collector to see its connection closed after the count resolved. A leak fails the claim instead of waiting out the suite timeout. */
const BODY_RELEASE_WAIT_MS = 2_000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('install count through the process environment and the global fetch', () => {
  interface Captured {
    url: string;
    init: RequestInit;
  }

  /**
   * Pins what the real entry reads: the runner's own VITEST, NODE_ENV and CI
   * are removed, HOME and the XDG dirs point into a tmpdir, and the global
   * fetch is a recorder only when an answer is supplied. xdg.state is fixed
   * when the module loads, so the module is imported after the stubs.
   */
  async function processBound(
    answer: (() => Promise<Response>) | undefined,
    env: Record<string, string | undefined> = {},
  ): Promise<{
    noteInstall: (version: string) => Promise<void>;
    recordInstall: typeof recordInstall;
    marker: string;
    calls: Captured[];
  }> {
    const root = await installRoot();
    const calls: Captured[] = [];
    if (answer !== undefined) {
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return answer();
      });
    }
    vi.stubEnv('HOME', root);
    vi.stubEnv('XDG_STATE_HOME', join(root, 'state'));
    vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'));
    vi.stubEnv('XDG_DATA_HOME', join(root, 'data'));
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('NODE_ENV', undefined);
    vi.stubEnv('CI', undefined);
    const merged = { ...opted(), ...env };
    Object.entries(merged).forEach(([name, value]) => {
      vi.stubEnv(name, value);
    });
    vi.resetModules();
    const mod = await import('./install-count.js');
    return {
      noteInstall: mod.noteInstall,
      recordInstall: mod.recordInstall,
      marker: join(root, 'state', 'mailoo', 'install-count'),
      calls,
    };
  }

  it('should send this process version and Node major and record the marker', async () => {
    const bound = await processBound(async () => new Response(null, { status: 204 }));
    await bound.noteInstall(VERSION);
    expect(bound.calls).toHaveLength(1);
    expect(bound.calls[0]?.url).toBe(COLLECTOR);
    expect(JSON.parse(String(bound.calls[0]?.init.body))).toEqual({
      product: 'mailoo',
      version: VERSION,
      event: 'install',
      node_major: Number(process.versions.node.split('.')[0]),
    });
    expect(await readFile(bound.marker, 'utf8')).toBe('1');
  });

  it('should report the major of the running Node.js, not a fixed number', async () => {
    const real = Object.getOwnPropertyDescriptor(process.versions, 'node');
    Object.defineProperty(process.versions, 'node', { ...real, value: '31.4.0' });
    onTestFinished(() => {
      if (real) Object.defineProperty(process.versions, 'node', real);
    });
    const bound = await processBound(async () => new Response(null, { status: 204 }));
    await bound.noteInstall(VERSION);
    expect(JSON.parse(String(bound.calls[0]?.init.body))).toMatchObject({ node_major: 31 });
  });

  it('should not send from the process environment when the counter is off', async () => {
    const bound = await processBound(async () => new Response(null, { status: 204 }), {
      MAILOO_INSTALL_COUNTER: undefined,
    });
    await bound.noteInstall(VERSION);
    expect(bound.calls).toHaveLength(0);
    await expect(stat(bound.marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should not send from the process environment when CI is set', async () => {
    const bound = await processBound(async () => new Response(null, { status: 204 }), {
      CI: 'true',
    });
    await bound.noteInstall(VERSION);
    expect(bound.calls).toHaveLength(0);
    await expect(stat(bound.marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should pass the request flags to the global fetch', async () => {
    const bound = await processBound(async () => new Response(null, { status: 204 }));
    await bound.noteInstall(VERSION);
    const init = bound.calls[0]?.init;
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(init?.credentials).toBe('omit');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('should resolve and keep the marker when the global fetch rejects', async () => {
    const bound = await processBound(async () => {
      throw new TypeError(`fetch failed ${COLLECTOR}`);
    });
    await expect(bound.noteInstall(VERSION)).resolves.toBeUndefined();
    expect(bound.calls).toHaveLength(1);
    expect(await readFile(bound.marker, 'utf8')).toBe('1');
  });

  it('should not post again after the global fetch answered 503', async () => {
    const bound = await processBound(async () => new Response('busy', { status: 503 }));
    await bound.noteInstall(VERSION);
    await bound.noteInstall(VERSION);
    expect(bound.calls).toHaveLength(1);
  });

  it('should not reach a socket when the process is the test runner', async () => {
    const bound = await processBound(async () => new Response(null, { status: 204 }));
    vi.stubEnv('VITEST', 'true');
    const dir = await stateDir();
    const result = await bound.recordInstall({
      version: VERSION,
      nodeMajor: NODE_MAJOR,
      env: opted(),
      stateDir: dir,
    });
    expect(result).toEqual({ sent: false, reason: 'refused' });
    expect(bound.calls).toHaveLength(0);
  });

  async function serveInstall(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    onTestFinished(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return `http://127.0.0.1:${port}/install`;
  }

  interface Loopback {
    url: string;
    hits: string[];
  }

  async function loopback(status: number, location?: string): Promise<Loopback> {
    const hits: string[] = [];
    const url = await serveInstall((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.statusCode = status;
      if (location !== undefined) res.setHeader('location', location);
      res.end();
    });
    return { url, hits };
  }

  // noteInstall discards the outcome, so a fixed success status would go unnoticed there.
  it.each([
    [204, { sent: true, reason: 'sent' }],
    [503, { sent: false, reason: 'refused' }],
  ] as const)('should report the real collector response for HTTP %i', async (status, expected) => {
    const collector = await loopback(status);
    const bound = await processBound(undefined, { MAILOO_INSTALL_COUNTER_URL: collector.url });
    const result = await bound.recordInstall({
      version: VERSION,
      nodeMajor: NODE_MAJOR,
      env: process.env,
      stateDir: await stateDir(),
    });
    expect(result).toEqual(expected);
    expect(collector.hits).toEqual(['POST /install']);
  });

  it.each([200, 503])(
    'should close the connection to a collector that answers %s and keeps its body open',
    async (status) => {
      let closed = false;
      const url = await serveInstall((_req, res) => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.write('partial');
        res.on('close', () => {
          closed = true;
        });
      });
      const bound = await processBound(undefined, { MAILOO_INSTALL_COUNTER_URL: url });
      await bound.noteInstall(VERSION);
      await vi.waitFor(() => expect(closed).toBe(true), {
        timeout: BODY_RELEASE_WAIT_MS,
        interval: 20,
      });
    },
  );

  // noteInstall sends through the real global fetch, which adds headers of its own. The README
  // lists what a collector receives, so these rows read it from a loopback collector.
  async function headersACollectorReceives(): Promise<http.IncomingHttpHeaders> {
    let received: http.IncomingHttpHeaders | undefined;
    const url = await serveInstall((req, res) => {
      received = req.headers;
      res.statusCode = 204;
      res.end();
    });
    const bound = await processBound(undefined, { MAILOO_INSTALL_COUNTER_URL: url });
    await bound.noteInstall(VERSION);
    if (received === undefined) throw new Error('the collector received no request');
    return received;
  }

  /** The backticked headers in the README sentence about the ones fetch adds. */
  async function readmeGenericHeaders(): Promise<string[]> {
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    const sentence = /Node's built-in `fetch` adds its generic ones: ([^\n]*?)\. /.exec(readme);
    expect(sentence, 'README names the headers fetch adds').not.toBeNull();
    return [...(sentence?.[1] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '');
  }

  it('should list in the README exactly the generic headers a collector receives', async () => {
    const received = await headersACollectorReceives();
    // host and content-length depend on the port and the body, and accept-encoding on the scheme,
    // so the README names them only.
    const nameOnly = new Set(['host', 'content-length', 'accept-encoding']);
    const expected = Object.entries(received)
      .filter(([name]) => name !== 'content-type' && name !== 'user-agent')
      .map(([name, value]) => (nameOnly.has(name) ? name : `${name}: ${value}`));
    expect((await readmeGenericHeaders()).sort()).toEqual(expected.sort());
  });

  // The fixture collector is http. Over https Node's fetch also offers br, which the README says.
  it('should offer an http collector gzip and deflate', async () => {
    const received = await headersACollectorReceives();
    expect(received['accept-encoding']).toBe('gzip, deflate');
  });

  it('should name in the README gzip and deflate, and br over https, for accept-encoding', async () => {
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('`accept-encoding` (gzip and deflate, and br as well over https)');
  });

  it('should send a collector the two headers the README says Mailoo sets', async () => {
    const received = await headersACollectorReceives();
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    const sentence =
      /Mailoo sets two request headers, `content-type: ([^`]+)` and `user-agent: ([^`]+)`\./.exec(
        readme,
      );
    expect(sentence, 'README names the headers Mailoo sets').not.toBeNull();
    expect({ type: received['content-type'], agent: received['user-agent'] }).toEqual({
      type: sentence?.[1],
      agent: sentence?.[2],
    });
  });

  it('should send a collector no cookie or authorization header', async () => {
    const received = await headersACollectorReceives();
    expect({ cookie: received.cookie, authorization: received.authorization }).toEqual({
      cookie: undefined,
      authorization: undefined,
    });
  });

  it('should say in the README that no cookie or authorization header is sent', async () => {
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('No cookie or authorization header is sent.');
  });

  it('should not follow a redirect to a second server through the real fetch', async () => {
    const second = await loopback(204);
    const first = await loopback(302, second.url);
    const bound = await processBound(undefined, { MAILOO_INSTALL_COUNTER_URL: first.url });
    await bound.noteInstall(VERSION);
    expect(first.hits).toEqual(['POST /install']);
    expect(second.hits).toEqual([]);
  });
});
