import { Server } from '@modelcontextprotocol/sdk/server/index.js';

import { meta } from '../test-support/hooks-harness.js';
import {
  account,
  deleteSession,
  flows,
  mockImap,
  openSession,
  startHost,
  testConfig,
} from '../test-support/http-session-harness.js';

const auditHome = await vi.hoisted(async () => {
  const { pinAuditHome } = await import('../test-support/audit-home.js');
  return pinAuditHome();
});

afterAll(async () => {
  await auditHome.restore();
});

function recordSampling(): Server[] {
  const sampled: Server[] = [];
  vi.spyOn(Server.prototype, 'createMessage').mockImplementation(async function recordSample(
    this: Server,
  ) {
    sampled.push(this);
    return {
      model: 'fast',
      role: 'assistant',
      content: { type: 'text', text: '[]' },
    };
  });
  return sampled;
}

describe('HTTP session account state', () => {
  it('should start one watcher per account and dispatch hooks once for two sessions', async () => {
    const imap = mockImap();
    const config = testConfig({
      readOnly: false,
      watcherEnabled: true,
      accounts: [account()],
      rules: [
        {
          name: 'from-alice',
          match: { from: 'alice@example.com' },
          actions: { labels: ['in'] },
        },
      ],
    });
    const session = await startHost(config, imap);
    await openSession(session, 1, false);
    await openSession(session, 2, false);
    await session.host.ready;
    // A second session that starts its own watcher does so before the handshake returns.
    expect(flows).toHaveLength(1);

    const exists = flows[0]?.handlers.exists;
    if (!exists) throw new Error('watcher did not register IDLE');
    exists({ path: 'INBOX', count: 2, prevCount: 1 });
    await vi.waitFor(() => {
      expect(imap.addLabel.mock.calls).toEqual([['personal', '5', 'INBOX', 'in', '7']]);
    });
  });

  it('should probe filing folders only for accounts assigned to hooks', async () => {
    const imap = mockImap();
    const probes: string[] = [];
    imap.listMailboxPaths = async (name) => {
      probes.push(name);
      return ['INBOX'];
    };
    const config = testConfig({
      readOnly: false,
      onNewEmail: 'notify',
      accounts: [account(), { ...account(), name: 'work' }],
    });
    config.settings.hooks.accounts = ['work'];
    config.settings.systemOne.enabled = true;
    const previousKey = process.env.TYPESAFE_API_KEY;
    vi.stubEnv('TYPESAFE_API_KEY', 'test-placeholder');
    try {
      const session = await startHost(config, imap);
      await openSession(session, 1, false);
      await session.host.ready;
      expect(probes).toEqual(['work']);
    } finally {
      vi.stubEnv('TYPESAFE_API_KEY', previousKey);
    }
  });

  it('should sample on the latest live sampling session and keep static rules after it closes', async () => {
    const imap = mockImap();
    const sampled = recordSampling();

    const config = testConfig({
      readOnly: false,
      onNewEmail: 'triage',
      rules: [
        {
          name: 'ruled',
          match: { subject: 'ruled' },
          actions: { labels: ['kept'] },
        },
      ],
    });
    const session = await startHost(config, imap);
    const sidA = await openSession(session, 1, true);
    const sidB = await openSession(session, 2, false);
    const scopeA = session.host.scopeFor(sidA);
    const scopeB = session.host.scopeFor(sidB);
    if (!scopeA || !scopeB) throw new Error('missing session');
    await session.host.ready;

    scopeA.events.emit('email:new', {
      account: 'personal',
      mailbox: 'INBOX',
      emails: [meta({ id: '1', subject: 'needs-ai' })],
    });
    await vi.waitFor(() => {
      expect(sampled).toEqual([scopeA.server]);
    });
    expect(sampled).not.toContain(scopeB.server);

    const callsToA = () => sampled.filter((server) => server === scopeA.server).length;
    const beforeDispose = callsToA();
    expect(await deleteSession(session, sidA)).toBeLessThan(300);

    scopeB.events.emit('email:new', {
      account: 'personal',
      mailbox: 'INBOX',
      uidValidity: '7',
      emails: [meta({ id: '2', subject: 'ruled' }), meta({ id: '3', subject: 'needs-ai' })],
    });
    await vi.waitFor(() => {
      expect(imap.addLabel).toHaveBeenCalledWith('personal', '2', 'INBOX', 'kept', '7');
    });
    expect(callsToA()).toBe(beforeDispose);
    expect(sampled.filter((server) => server === scopeA.server)).toHaveLength(1);
  });

  it('should sample on the newest sampling session and fall back to an older one after it closes', async () => {
    const imap = mockImap();
    const sampled = recordSampling();

    const session = await startHost(
      testConfig({
        readOnly: false,
        onNewEmail: 'triage',
      }),
      imap,
    );
    // Boot binds the first sampling client. Later clients must move the target;
    // opening them before ready lets boot see every candidate at once.
    const sidA = await openSession(session, 1, true);
    await session.host.ready;
    const sidB = await openSession(session, 2, false);
    const sidC = await openSession(session, 3, true);
    const scopeA = session.host.scopeFor(sidA);
    const scopeB = session.host.scopeFor(sidB);
    const scopeC = session.host.scopeFor(sidC);
    if (!scopeA || !scopeB || !scopeC) throw new Error('missing session');

    const emit = (id: string): void => {
      scopeA.events.emit('email:new', {
        account: 'personal',
        mailbox: 'INBOX',
        emails: [meta({ id, subject: 'needs-ai' })],
      });
    };

    emit('1');
    await vi.waitFor(() => {
      expect(sampled).toEqual([scopeC.server]);
    });

    expect(await deleteSession(session, sidC)).toBeLessThan(300);
    await scopeC.dispose();

    emit('2');
    await vi.waitFor(() => {
      expect(sampled).toEqual([scopeC.server, scopeA.server]);
    });
  });

  it('should sample on the second session when the first session does not support sampling', async () => {
    const imap = mockImap();
    const sampled = recordSampling();

    const session = await startHost(
      testConfig({
        readOnly: false,
        onNewEmail: 'triage',
      }),
      imap,
    );
    const sidA = await openSession(session, 1, false);
    await session.host.ready;
    const sidB = await openSession(session, 2, true);
    const scopeA = session.host.scopeFor(sidA);
    const scopeB = session.host.scopeFor(sidB);
    if (!scopeA || !scopeB) throw new Error('missing session');

    scopeA.events.emit('email:new', {
      account: 'personal',
      mailbox: 'INBOX',
      emails: [meta({ id: '1', subject: 'needs-ai' })],
    });
    await vi.waitFor(() => {
      expect(sampled).toEqual([scopeB.server]);
    });
  });
});
