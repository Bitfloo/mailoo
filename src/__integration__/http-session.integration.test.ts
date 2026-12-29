/**
 * Two HTTP clients on one process. Each initialize gets its own MCP session.
 * Scheduled mail stays in the process queue after a session closes.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import ConnectionManager from '../connections/manager.js';
import { createHttpMcpHost } from '../safety/http-mcp-host.js';
import { resolveHttpListen, startGuardedHttpServers } from '../safety/http-transport.js';
import CalendarService from '../services/calendar.service.js';
import HooksService from '../services/hooks.service.js';
import ImapService from '../services/imap.service.js';
import LocalCalendarService from '../services/local-calendar.service.js';
import { MailArrival } from '../services/mail-arrival/index.js';
import RemindersService from '../services/reminders.service.js';
import TemplateService from '../services/template.service.js';
import hold from '../test-support/hold.js';
import { send } from '../test-support/http-transport-harness.js';
import {
  BODY_LIMIT_BYTES,
  postInitialize,
  postRpc,
  removeQueueRoot,
  startHost,
  testConfig,
} from './helpers/http-host.js';

describe('HTTP session isolation', () => {
  const ttlMs = 5_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2028-01-15T00:00:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should keep scheduled mail after the HTTP session that created it closes', async () => {
    const queueRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-http-host-'));
    const scheduledDir = path.join(queueRoot, 'scheduled');
    const connections = new ConnectionManager([]);
    const host = await createHttpMcpHost({
      config: testConfig(),
      connections,
      imap: new ImapService(connections),
      templateService: new TemplateService(path.join(queueRoot, 'templates')),
      calendarService: new CalendarService(),
      localCalendarService: new LocalCalendarService(),
      remindersService: new RemindersService(),
      bodyLimitBytes: 1024 * 1024,
      scheduledDir,
      ttlMs,
      now: () => 1_000,
    });
    const policy = resolveHttpListen({ port: 0, host: '127.0.0.1' });
    const listener = await startGuardedHttpServers(policy, host.handle);
    try {
      const first = await postInitialize(listener.port, 1);
      const second = await postInitialize(listener.port, 2);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.sessionId).not.toBe('');
      expect(first.sessionId).not.toBe(second.sessionId);

      const scopeA = host.scopeFor(first.sessionId);
      const scopeB = host.scopeFor(second.sessionId);
      if (!scopeA || !scopeB) {
        throw new Error('missing session scope');
      }
      const sendAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const scheduled = await scopeA.scheduler.schedule('box', {
        to: ['a@example.com'],
        subject: 'shared',
        body: 'hidden',
        sendAt,
      });
      expect((await scopeB.scheduler.list({ status: 'pending' })).map((item) => item.id)).toEqual([
        scheduled.id,
      ]);
      expect(host.scopeFor(first.sessionId)).toBeDefined();
      await host.close();
      const queueFile = path.join(scheduledDir, `${scheduled.id}.json`);
      expect(JSON.parse(await fs.readFile(queueFile, 'utf8'))).toMatchObject({
        subject: 'shared',
        status: 'pending',
      });
    } finally {
      await host.close();
      await listener.close();
      await removeQueueRoot(queueRoot);
    }
  });

  it('should drop an idle HTTP session without deleting scheduled mail', async () => {
    let now = 1_000;
    const queueRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-http-host-'));
    const scheduledDir = path.join(queueRoot, 'scheduled');
    const connections = new ConnectionManager([]);
    const host = await createHttpMcpHost({
      config: testConfig(),
      connections,
      imap: new ImapService(connections),
      templateService: new TemplateService(path.join(queueRoot, 'templates')),
      calendarService: new CalendarService(),
      localCalendarService: new LocalCalendarService(),
      remindersService: new RemindersService(),
      bodyLimitBytes: 1024 * 1024,
      scheduledDir,
      ttlMs,
      now: () => now,
    });
    const policy = resolveHttpListen({ port: 0, host: '127.0.0.1' });
    const listener = await startGuardedHttpServers(policy, host.handle);
    try {
      const first = await postInitialize(listener.port, 1);
      now = 2_000;
      const second = await postInitialize(listener.port, 2);
      const scopeA = host.scopeFor(first.sessionId);
      const scopeB = host.scopeFor(second.sessionId);
      if (!scopeA || !scopeB) {
        throw new Error('missing session scope');
      }
      const sendAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const expired = await scopeA.scheduler.schedule('box', {
        to: ['a@example.com'],
        subject: 'from-idle-session',
        body: 'hidden',
        sendAt,
      });
      await scopeB.scheduler.schedule('box', {
        to: ['b@example.com'],
        subject: 'from-live-session',
        body: 'hidden',
        sendAt,
      });
      now = 1_000 + ttlMs + 1;
      const third = await postInitialize(listener.port, 3);
      expect(third.status).toBe(200);
      expect(host.scopeFor(first.sessionId)).toBeUndefined();
      expect(
        (await host.scheduler.list({ status: 'pending' })).map((item) => item.subject).sort(),
      ).toEqual(['from-idle-session', 'from-live-session']);
      expect(
        JSON.parse(await fs.readFile(path.join(scheduledDir, `${expired.id}.json`), 'utf8')),
      ).toMatchObject({
        subject: 'from-idle-session',
      });
    } finally {
      await host.close();
      await listener.close();
      await removeQueueRoot(queueRoot);
    }
  });
});

async function initializeWriters(port: number) {
  const { sessionId } = await postInitialize(port, 1);
  await postRpc(port, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), {
    sessionId,
  });
}

// A check still running after close() can recreate the queue after its owner removes it.
it('should wait for the first scheduler check before closing the HTTP host', async () => {
  const config = testConfig();
  config.settings.readOnly = false;
  const running = await startHost({ now: 1_000 }, 5_000, config);
  const { held, release } = hold();
  const events: string[] = [];
  const check = vi.spyOn(running.host.scheduler, 'checkAndSend').mockImplementation(async () => {
    events.push('checking');
    await held;
    events.push('checked');
    return { sent: 0, failed: 0, deferred: 0, errors: [] };
  });
  try {
    await initializeWriters(running.port);
    await running.host.ready;
    const closing = running.host.close().then(() => {
      events.push('closed');
    });
    // Let close() drain its session promises while the queue check is still blocked.
    await new Promise(setImmediate);
    release();
    await closing;
    expect(events).toEqual(['checking', 'checked', 'closed']);
  } finally {
    release();
    check.mockRestore();
    await running.stop();
  }
});

it('should not start the scheduler or hooks if the host closes while arrival rules load', async () => {
  const config = testConfig();
  config.settings.readOnly = false;
  config.settings.hooks.onNewEmail = 'notify';
  const running = await startHost({ now: 1_000 }, 5_000, config);
  const { held, release } = hold();
  const loading = vi.spyOn(MailArrival, 'tryCreate').mockImplementation(async () => {
    await held;
    return null;
  });
  const check = vi
    .spyOn(running.host.scheduler, 'checkAndSend')
    .mockResolvedValue({ sent: 0, failed: 0, deferred: 0, errors: [] });
  try {
    await initializeWriters(running.port);
    const closing = running.host.close();
    await new Promise(setImmediate);
    release();
    await Promise.all([closing, running.host.ready]);
    expect({
      loads: loading.mock.calls.length,
      checks: check.mock.calls.length,
      listeners: running.host.events.listenerCount('email:new'),
    }).toEqual({ loads: 1, checks: 0, listeners: 0 });
  } finally {
    release();
    loading.mockRestore();
    check.mockRestore();
    await running.stop();
  }
});

// The host parses a POST body before it routes; a body that is not JSON gets
// the JSON-RPC parse error, not the generic 400 for a missing session id.
describe('HTTP request bodies', () => {
  it('should answer 400 with JSON-RPC error -32700 when the POST body is not JSON', async () => {
    const running = await startHost({ now: 1_000 }, 5_000);
    try {
      const response = await postRpc(running.port, '{not json');

      expect({
        status: response.status,
        contentType: response.headers['content-type'],
        body: JSON.parse(response.body),
      }).toEqual({
        status: 400,
        contentType: 'application/json',
        body: { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null },
      });
    } finally {
      await running.stop();
    }
  });

  it('should answer 400 -32000 when a POST without a session id has an empty body', async () => {
    const running = await startHost({ now: 1_000 }, 5_000);
    try {
      const response = await postRpc(running.port, '');
      const { error } = JSON.parse(response.body) as { error: { code: number } };

      expect({ status: response.status, code: error.code }).toEqual({ status: 400, code: -32000 });
    } finally {
      await running.stop();
    }
  });

  it('should answer 413 when a chunked POST body is one byte over the limit', async () => {
    const running = await startHost({ now: 1_000 }, 5_000);
    try {
      const headers = { host: `127.0.0.1:${running.port}`, 'content-type': 'application/json' };
      const body = Buffer.alloc(BODY_LIMIT_BYTES + 1, 'x');
      const response = await send(running.port, headers, { method: 'POST', body });

      expect(response.status).toBe(413);
    } finally {
      await running.stop();
    }
  });
});

// A session dispose that rejected had no handler until host.close(). Node ends
// the process on an unhandled rejection, so one failed cleanup dropped every
// session.
describe('HTTP session dispose', () => {
  it('should report a failed session dispose on stderr when the session terminates', async () => {
    const writable = testConfig();
    writable.settings.readOnly = false;
    const running = await startHost({ now: 1_000 }, 5_000, writable);
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${running.port}/mcp`),
    );
    const client = new Client({ name: 'mailoo-dispose', version: '0.0.0' });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await client.connect(transport);
      await running.host.ready;
      // Refreshing the sampling target is the step of dispose that can throw;
      // nothing outside the host reaches it otherwise.
      const refresh = vi
        .spyOn(HooksService.prototype, 'setSamplingTarget')
        .mockImplementation(() => {
          throw new Error('sampling target refresh failed');
        });
      await transport.terminateSession();

      await vi.waitFor(() => {
        expect(stderr.mock.calls.map(([chunk]) => String(chunk))).toContain(
          '[mailoo] HTTP session dispose failed: sampling target refresh failed\n',
        );
      });
      refresh.mockRestore();
    } finally {
      stderr.mockRestore();
      vi.restoreAllMocks();
      await client.close().catch(() => undefined);
      await running.stop();
    }
  });
});
