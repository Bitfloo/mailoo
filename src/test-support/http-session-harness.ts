import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type ImapService from '../services/imap.service.js';
import type { AccountConfig, AppConfig, HookRule } from '../types/index.js';
import { send } from './http-transport-harness.js';

// The scheduler resolves the queue path on import, before the first session opens.
const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-http-scope-'));
vi.stubEnv('XDG_STATE_HOME', stateHome);

const { flows } = vi.hoisted(() => ({
  flows: [] as {
    handlers: Record<string, (data: { path: string; count: number; prevCount: number }) => void>;
  }[],
}));

vi.mock('imapflow', () => {
  class MockImapFlow {
    usable = true;

    mailbox = { uidNext: 5, uidValidity: 7n };

    handlers: Record<string, (data: { path: string; count: number; prevCount: number }) => void> =
      {};

    connect = vi.fn(async () => undefined);

    logout = vi.fn(async () => undefined);

    mailboxOpen = async () => this.mailbox;

    getMailboxLock = vi.fn(async () => ({ release: () => undefined }));

    on = (
      event: string,
      handler: (data: { path: string; count: number; prevCount: number }) => void,
    ) => {
      this.handlers[event] = handler;
    };

    // uidNext 5 → last seen 4, so uid 5 is one new message.
    fetch = async function* fetchNew(this: MockImapFlow) {
      yield {
        uid: this.mailbox.uidNext,
        flags: new Set<string>(),
        envelope: {
          subject: 'Hello',
          from: [{ address: 'alice@example.com' }],
          to: [{ address: 'me@example.com' }],
          date: new Date('2026-09-21T00:00:00.000Z'),
        },
      };
    };

    constructor() {
      flows.push(this);
    }
  }
  return { ImapFlow: MockImapFlow };
});

const { SCHEDULED_DIR } = await import('../config/xdg.js');
const { default: ConnectionManager } = await import('../connections/manager.js');
const { resolveHttpListen, startGuardedHttpServers } = await import('../safety/http-transport.js');
const { createHttpMcpHost } = await import('../safety/http-mcp-host.js');
const { default: CalendarService } = await import('../services/calendar.service.js');
const { default: ImapServiceClass } = await import('../services/imap.service.js');
const { default: LocalCalendarService } = await import('../services/local-calendar.service.js');
const { default: RemindersService } = await import('../services/reminders.service.js');
const { default: TemplateService } = await import('../services/template.service.js');

export { ConnectionManager, flows, ImapServiceClass, SCHEDULED_DIR };

const alerts = {
  desktop: false,
  sound: false,
  urgencyThreshold: 'high' as const,
  webhookUrl: '',
  webhookEvents: ['urgent' as const],
};

export function account(): AccountConfig {
  return {
    name: 'personal',
    email: 'me@example.com',
    username: 'me@example.com',
    password: 'password',
    imap: { host: 'imap.example.com', port: 993, tls: true, starttls: false, verifySsl: true },
    smtp: { host: 'smtp.example.com', port: 465, tls: true, starttls: false, verifySsl: true },
  };
}

export function testConfig(overrides: {
  rateLimit?: number;
  readOnly?: boolean;
  watcherEnabled?: boolean;
  onNewEmail?: 'triage' | 'notify' | 'none';
  rules?: HookRule[];
  accounts?: AccountConfig[];
}): AppConfig {
  return {
    settings: {
      rateLimit: overrides.rateLimit ?? 2,
      readOnly: overrides.readOnly ?? true,
      saveToSent: false,
      watcher: {
        enabled: overrides.watcherEnabled ?? false,
        folders: ['INBOX'],
        idleTimeout: 1740,
      },
      systemOne: {
        enabled: false,
        model: 'jev-latest',
        includeBody: false,
        bodyMaxChars: 6000,
        autoMove: false,
        autoFlag: false,
        folders: [],
        sourceFolders: ['INBOX'],
        thresholds: {
          folderFitMin: 0.85,
          spamHigh: 0.72,
          spamUncertainLow: 0.4,
          spamUncertainHigh: 0.6,
          injectionHigh: 0.75,
          importanceFlagMin: 3,
          importanceMinConfidence: 0.7,
          isCriticalMin: 0.85,
        },
      },
      hooks: {
        onNewEmail: overrides.onNewEmail ?? 'notify',
        preset: 'priority-focus',
        autoLabel: false,
        autoFlag: false,
        batchDelay: 0,
        rules: overrides.rules ?? [],
        alerts,
      },
    },
    accounts: overrides.accounts ?? [],
  };
}

export function mockImap(): ImapService & {
  addLabel: ReturnType<typeof vi.fn>;
  saveDraft: ReturnType<typeof vi.fn>;
} {
  return {
    saveDraft: vi.fn().mockRejectedValue(new Error('draft unavailable')),
    deleteEmail: vi.fn().mockResolvedValue(undefined),
    addLabel: vi.fn().mockResolvedValue(undefined),
    setFlags: vi.fn().mockResolvedValue(undefined),
    moveEmail: vi.fn().mockResolvedValue(undefined),
  } as unknown as ImapService & {
    addLabel: ReturnType<typeof vi.fn>;
    saveDraft: ReturnType<typeof vi.fn>;
  };
}

interface RunningHost {
  host: Awaited<ReturnType<typeof createHttpMcpHost>>;
  port: number;
  close: () => Promise<void>;
}

const running: RunningHost[] = [];

export async function startHost(
  config: AppConfig,
  imap: ImapService = new ImapServiceClass(new ConnectionManager([])),
  connections = new ConnectionManager(config.accounts),
): Promise<RunningHost> {
  const root = await fs.mkdtemp(path.join(stateHome, 'host-'));
  const host = await createHttpMcpHost({
    config,
    connections,
    imap,
    templateService: new TemplateService(path.join(root, 'templates')),
    calendarService: new CalendarService(),
    localCalendarService: new LocalCalendarService(),
    remindersService: new RemindersService(),
    bodyLimitBytes: 1024 * 1024,
    ttlMs: 60_000,
    now: () => 1_000,
  });
  const listener = await startGuardedHttpServers(
    resolveHttpListen({ port: 0, host: '127.0.0.1' }),
    host.handle,
  );
  const session: RunningHost = {
    host,
    port: listener.port,
    close: async () => {
      await host.close();
      await listener.close();
      await connections.closeAll();
    },
  };
  running.push(session);
  return session;
}

async function post(
  port: number,
  body: string,
  sessionId?: string,
): Promise<{ status: number; sessionId: string }> {
  const bytes = Buffer.from(body);
  const response = await send(
    port,
    {
      host: `127.0.0.1:${port}`,
      'content-type': 'application/json',
      'content-length': String(bytes.length),
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    { method: 'POST', body: bytes },
  );
  const header = response.headers['mcp-session-id'];
  const id = Array.isArray(header) ? (header[0] ?? '') : (header ?? '');
  return { status: response.status, sessionId: id };
}

function initializeBody(id: number, sampling: boolean): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: sampling ? { sampling: {} } : {},
      clientInfo: { name: 'mailoo-session-test', version: '0.0.0' },
    },
  });
}

export async function openSession(
  session: RunningHost,
  id: number,
  sampling: boolean,
): Promise<string> {
  const initialized = await post(session.port, initializeBody(id, sampling));
  expect(initialized.status).toBe(200);
  expect(initialized.sessionId).not.toBe('');
  const noted = await post(
    session.port,
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    initialized.sessionId,
  );
  expect(noted.status).toBeLessThan(300);
  return initialized.sessionId;
}

export async function deleteSession(session: RunningHost, sessionId: string): Promise<number> {
  const response = await send(
    session.port,
    {
      host: `127.0.0.1:${session.port}`,
      'mcp-session-id': sessionId,
      accept: 'application/json, text/event-stream',
    },
    { method: 'DELETE' },
  );
  return response.status;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map(async (session) => session.close()));
  await fs.rm(path.join(stateHome, 'mailoo'), { recursive: true, force: true });
  flows.splice(0);
  vi.restoreAllMocks();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(stateHome, { recursive: true, force: true });
});
