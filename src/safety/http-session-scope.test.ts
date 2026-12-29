/**
 * HTTP sessions share account state (L3: queue, rate limit, watcher, hooks)
 * and only the MCP session is per client (L2: sampling target).
 * XDG_STATE_HOME is pinned before the queue path is imported.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import hold from '../test-support/hold.js';
import {
  account,
  ConnectionManager,
  deleteSession,
  ImapServiceClass,
  mockImap,
  openSession,
  SCHEDULED_DIR,
  startHost,
  testConfig,
} from '../test-support/http-session-harness.js';

function freezeDate() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2028-01-15T00:00:00.000Z') });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

describe('HTTP session account state', () => {
  it('should keep scheduled mail in SCHEDULED_DIR after the session that wrote it is disposed', async () => {
    freezeDate();
    const imap = mockImap();
    const session = await startHost(testConfig({}), imap);
    const sid = await openSession(session, 1, false);
    const scope = session.host.scopeFor(sid);
    if (!scope) throw new Error('missing session');
    const sendAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const scheduled = await scope.scheduler.schedule('personal', {
      to: ['a@example.com'],
      subject: 'tomorrow',
      body: 'still queued',
      sendAt,
    });

    expect(await deleteSession(session, sid)).toBeLessThan(300);
    // DELETE starts dispose without waiting; join it so a queued directory removal is visible.
    await scope.dispose();
    const queueFile = path.join(SCHEDULED_DIR, `${scheduled.id}.json`);
    expect(JSON.parse(await fs.readFile(queueFile, 'utf8'))).toMatchObject({
      id: scheduled.id,
      subject: 'tomorrow',
      status: 'pending',
    });
    expect((await scope.scheduler.list({ status: 'pending' })).map((item) => item.subject)).toEqual(
      ['tomorrow'],
    );
  });

  it('should refuse the (N+1)th send across two sessions when the account rate limit is N', async () => {
    freezeDate();
    const rateLimit = 2;
    const config = testConfig({ rateLimit, accounts: [account()], readOnly: false });
    const connections = new ConnectionManager(config.accounts);
    vi.spyOn(connections, 'getSmtpTransport').mockResolvedValue({
      sendMail: async () => ({ messageId: '<sent@example.com>' }),
    } as never);
    const session = await startHost(config, new ImapServiceClass(connections), connections);
    const sidA = await openSession(session, 1, false);
    const sidB = await openSession(session, 2, false);
    const scopeA = session.host.scopeFor(sidA);
    const scopeB = session.host.scopeFor(sidB);
    if (!scopeA || !scopeB) throw new Error('missing session');
    const message = {
      to: ['a@example.com'],
      subject: 'hello',
      body: 'body',
    };

    await expect(scopeA.smtp.sendEmail('personal', message)).resolves.toMatchObject({
      status: 'sent',
    });
    await expect(scopeB.smtp.sendEmail('personal', message)).resolves.toMatchObject({
      status: 'sent',
    });
    await expect(scopeA.smtp.sendEmail('personal', message)).rejects.toThrow(/Rate limit exceeded/);
  });

  it('should not register an EmailEventBus listener for an HTTP session', async () => {
    const session = await startHost(testConfig({ readOnly: true }));
    const sidA = await openSession(session, 1, false);
    const scopeA = session.host.scopeFor(sidA);
    if (!scopeA) throw new Error('missing session');
    const baseline = scopeA.events.listenerCount('email:new');
    await openSession(session, 2, false);
    expect(scopeA.events.listenerCount('email:new')).toBe(baseline);
  });

  it('should not start a scheduled-send check while the previous one is still running', async () => {
    const { SCHEDULER_INTERVAL_MS } = await import('../services/scheduler.service.js');
    const { held, release } = hold();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const session = await startHost(testConfig({ readOnly: false }));
      let checks = 0;
      vi.spyOn(session.host.scheduler, 'checkAndSend').mockImplementation(async () => {
        checks += 1;
        await held;
        return { sent: 0, failed: 0, deferred: 0, errors: [] };
      });
      await openSession(session, 1, false);
      await session.host.ready;
      // A slow SMTP server: the first check outlasts three intervals.
      vi.advanceTimersByTime(3 * SCHEDULER_INTERVAL_MS);
      const whileFirstRuns = checks;
      release();
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      vi.advanceTimersByTime(SCHEDULER_INTERVAL_MS);
      expect({ whileFirstRuns, afterItFinished: checks }).toEqual({
        whileFirstRuns: 1,
        afterItFinished: 2,
      });
    } finally {
      // The host waits for any active check, even when setup or an assertion fails.
      release();
      vi.useRealTimers();
    }
  });

  it('should stop scheduled-send checks once the host closes', async () => {
    const { SCHEDULER_INTERVAL_MS } = await import('../services/scheduler.service.js');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const session = await startHost(testConfig({ readOnly: false }));
      let checks = 0;
      vi.spyOn(session.host.scheduler, 'checkAndSend').mockImplementation(async () => {
        checks += 1;
        return { sent: 0, failed: 0, deferred: 0, errors: [] };
      });
      await openSession(session, 1, false);
      await session.host.ready;
      await session.host.close();
      const atClose = checks;
      await vi.advanceTimersByTimeAsync(3 * SCHEDULER_INTERVAL_MS);
      expect({ atClose, afterThreeIntervals: checks }).toEqual({
        atClose: 1,
        afterThreeIntervals: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('should log a scheduled-send check that fails at warning', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const logged: unknown[] = [];
    vi.spyOn(McpServer.prototype, 'sendLoggingMessage').mockImplementation(async (params) => {
      logged.push(params);
    });
    const session = await startHost(testConfig({ readOnly: false }));
    vi.spyOn(session.host.scheduler, 'checkAndSend').mockRejectedValue(
      new Error('EACCES: permission denied, mkdir'),
    );
    await openSession(session, 1, false);
    await session.host.ready;
    await vi.waitFor(() => {
      expect(logged).toContainEqual({
        level: 'warning',
        logger: 'scheduler',
        data: 'Scheduled send check failed: EACCES: permission denied, mkdir',
      });
    });
  });
});
