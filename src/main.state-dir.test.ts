/**
 * The Mailoo state directory holds the writer lease, the queued mail and the
 * calendar state. A server start restricts an existing one to its owner on every
 * path, with the install count switched off, so no other step has to do it. A
 * missing one is left missing: a read-only start writes nothing.
 */

import type { ChildProcess } from 'node:child_process';
import { chmod, mkdir, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { SPAWN_TEST_MS, startMailoo, withinMs } from './test-support/install-count-child.js';

const ENTRY_CONFIG = `
[settings]
read_only = true

[[accounts]]
name = "test"
email = "test@example.com"
password = "secret"

[accounts.imap]
host = "imap.example.com"

[accounts.smtp]
host = "smtp.example.com"
`;

/** Not an allowed endpoint, so the count is refused before it touches the state directory. */
const NO_COUNT_URL = 'ftp://collector.invalid/install';

const INITIALIZE = `${JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'state-dir-test', version: '0.0.0' },
  },
})}\n`;

const START_WAIT_MS = 30_000;

/** The directory modes a start leaves are those of the umask it ran under, so this pins it. */
async function startUnderUmask(
  args: string[],
  existing: number | undefined,
): Promise<{ child: ChildProcess; stateDir: string }> {
  const previous = process.umask(0o022);
  try {
    let stateDir = '';
    const started = await startMailoo(args, NO_COUNT_URL, ENTRY_CONFIG, [], async (paths) => {
      stateDir = path.join(paths.stateHome, 'mailoo');
      if (existing === undefined) return;
      await mkdir(stateDir, { recursive: true });
      await chmod(stateDir, existing);
    });
    return { child: started.child, stateDir };
  } finally {
    process.umask(previous);
  }
}

async function modeOf(dir: string): Promise<number> {
  // eslint-disable-next-line no-bitwise
  return (await stat(dir)).mode & 0o777;
}

/** Resolves once the child's `stream` has printed `text`. */
async function printed(child: ChildProcess, stream: 'stdout' | 'stderr', text: string) {
  return withinMs(
    new Promise<void>((resolve, reject) => {
      let seen = '';
      child[stream]?.on('data', (chunk: Buffer) => {
        seen += chunk.toString('utf8');
        if (seen.includes(text)) resolve();
      });
      child.once('exit', () => reject(new Error(`the server exited before it printed ${text}`)));
    }),
    START_WAIT_MS,
    `the server's ${text}`,
  );
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startedStdio(existing: number | undefined): Promise<string> {
  const { child, stateDir } = await startUnderUmask(['stdio'], existing);
  const answered = printed(child, 'stdout', '"id":1');
  child.stdin?.write(INITIALIZE);
  await answered;
  return stateDir;
}

async function startedHttp(existing: number | undefined): Promise<string> {
  const port = await freeLoopbackPort();
  const { child, stateDir } = await startUnderUmask(['http', String(port), '127.0.0.1'], existing);
  await printed(child, 'stderr', 'listening on');
  return stateDir;
}

describe.skipIf(process.platform === 'win32')('state directory at the server entry', () => {
  it.each([
    ['stdio', startedStdio],
    ['http', startedHttp],
  ] as const)(
    'should not create a missing state directory on a read-only %s start',
    async (_transport, start) => {
      await expect(stat(await start(undefined))).rejects.toMatchObject({ code: 'ENOENT' });
    },
    SPAWN_TEST_MS,
  );

  it.each([
    ['stdio', '755', startedStdio, 0o755],
    ['stdio', '775', startedStdio, 0o775],
    ['http', '755', startedHttp, 0o755],
    ['http', '775', startedHttp, 0o775],
  ] as const)(
    'should tighten an existing state directory on a read-only %s start from %s',
    async (_transport, _label, start, existing) => {
      expect(await modeOf(await start(existing))).toBe(0o700);
    },
    SPAWN_TEST_MS,
  );
});
