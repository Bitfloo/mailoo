import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Email, ScheduledEmail } from '../types/index.js';
import {
  buildTestAccount,
  createTestServices,
  TEST_ACCOUNT_NAME,
  TEST_EMAIL,
  type TestServices,
  waitForDelivery,
} from './helpers/index.js';

describe('scheduled mail on GreenMail', () => {
  let services: TestServices;
  let stateHome: string;
  let createdHere: string[] = [];

  beforeAll(async () => {
    stateHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-it-'));
    vi.stubEnv('XDG_STATE_HOME', stateHome);
    vi.stubEnv('XDG_DATA_HOME', stateHome);
    // The audit path is fixed at import. A delivery test can also run on its own.
    vi.resetModules();
    services = createTestServices(buildTestAccount());
    // GreenMail starts with neither folder, and cancel and delivery move the draft to Trash.
    // Without its own Trash this file passed only after another file had created one.
    const existing = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
    createdHere = ['Drafts', 'Trash'].filter(
      (name) => !existing.some((mailbox) => mailbox.path === name),
    );
    await Promise.all(
      createdHere.map((name) => services.imapService.createMailbox(TEST_ACCOUNT_NAME, name)),
    );
  });

  afterAll(async () => {
    // deleteMailbox refuses special-use folders, so the ones made here go through the client.
    const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
    await Promise.all(createdHere.map((name) => client.mailboxDelete(name)));
    await services.connections.closeAll();
    vi.unstubAllEnvs();
    await fs.rm(stateHome, { recursive: true, force: true });
  });

  it('keeps the draft when the schedule id is not a queue file name', async () => {
    const xdg = await import('../config/xdg.js');
    expect(xdg.SCHEDULED_DIR.startsWith(stateHome)).toBe(true);
    const { default: SchedulerService } = await import('../services/scheduler.service.js');
    const scheduler = new SchedulerService(services.smtpService, services.imapService);
    const marker = `queue-${Date.now()}`;
    const scheduled = await scheduler.schedule(TEST_ACCOUNT_NAME, {
      to: ['bob@localhost'],
      subject: marker,
      body: 'See you then.',
      sendAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    });

    expect(scheduled.draftMessageId).toBeTruthy();
    expect(scheduled.draftMailbox).toBeTruthy();
    const draftId = scheduled.draftMessageId ?? '';
    const draftMailbox = scheduled.draftMailbox ?? '';
    const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
    const { uidValidity } = await client.mailboxOpen(draftMailbox);
    expect(await scheduler.list()).toMatchObject([
      { id: scheduled.id, draftUidValidity: String(uidValidity) },
    ]);
    const before = await services.imapService.getEmail(TEST_ACCOUNT_NAME, draftId, draftMailbox);
    expect(before.subject).toContain(marker);

    await expect(scheduler.cancel('../canary/secret')).rejects.toThrow(/id/);
    const still = await services.imapService.getEmail(TEST_ACCOUNT_NAME, draftId, draftMailbox);
    expect(still.subject).toContain(marker);

    const result = await scheduler.cancel(scheduled.id);
    expect(result).toEqual({ cancelled: true, draftDeleted: true });
    await expect(
      services.imapService.getEmail(TEST_ACCOUNT_NAME, draftId, draftMailbox),
    ).rejects.toThrow(/not found in Drafts/);
    await expect(
      fs.readFile(path.join(xdg.SCHEDULED_DIR, `${scheduled.id}.json`), 'utf8'),
    ).rejects.toThrow();
  });

  type ScheduledContent = Pick<ScheduledEmail, 'subject' | 'inReplyTo' | 'references'>;

  async function prepareDue(queueDir: string, options: ScheduledContent) {
    const { default: SchedulerService } = await import('../services/scheduler.service.js');
    const scheduler = new SchedulerService(services.smtpService, services.imapService, queueDir);
    const scheduled = await scheduler.schedule(TEST_ACCOUNT_NAME, {
      to: [TEST_EMAIL],
      body: 'Due now.',
      sendAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      ...options,
    });
    // schedule() refuses a past send_at, so the stored record is moved back to make it due.
    const queuePath = path.join(queueDir, `${scheduled.id}.json`);
    const stored = JSON.parse(await fs.readFile(queuePath, 'utf8')) as ScheduledEmail;
    const due = { ...stored, sendAt: '2020-01-01T00:00:00.000Z' };
    return { scheduler, scheduled, queuePath, due };
  }

  it.each(['cancel', 'delivery'])(
    'should preserve a reused draft UID on %s after UIDVALIDITY changes',
    async (action) => {
      const queueDir = path.join(stateHome, `stale-${action}`);
      const subject = `stale-draft-${action}`;
      const { scheduler, queuePath, due } = await prepareDue(queueDir, { subject });
      const { draftMailbox: mailbox = '', draftMessageId: uid = '' } = due;
      const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
      const { uidValidity } = await client.mailboxOpen(mailbox);
      // Simulate a rebuilt folder where the same UID now belongs to another message.
      await fs.writeFile(
        queuePath,
        JSON.stringify({ ...due, draftUidValidity: String(uidValidity + 1n) }),
      );

      if (action === 'cancel') {
        expect(await scheduler.cancel(due.id)).toEqual({
          cancelled: true,
          draftDeleted: false,
        });
      } else {
        expect(await scheduler.checkAndSend()).toMatchObject({ sent: 1, errors: [] });
        await waitForDelivery(subject);
      }
      const kept = await services.imapService.getEmail(TEST_ACCOUNT_NAME, uid, mailbox);
      expect(kept.subject).toContain(subject);
      await services.imapService.deleteEmail(TEST_ACCOUNT_NAME, uid, mailbox, true);
    },
  );

  async function deliverDue(
    queueDir: string,
    options: ScheduledContent,
  ): Promise<{ id: string; email: Email; scheduled: ScheduledEmail }> {
    const { scheduler, scheduled, queuePath, due } = await prepareDue(queueDir, options);
    await fs.writeFile(queuePath, JSON.stringify(due));
    const result = await scheduler.checkAndSend();
    expect(result.errors).toEqual([]);
    await waitForDelivery(options.subject);
    const listed = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
      subject: options.subject,
    });
    const id = listed.items[0]?.id ?? '';
    return {
      id: scheduled.id,
      email: await services.imapService.getEmail(TEST_ACCOUNT_NAME, id, 'INBOX'),
      scheduled,
    };
  }

  it('should delete the IMAP draft once the scheduled email is delivered', async () => {
    const subject = `draft-cleanup-${Date.now()}`;
    const { scheduled } = await deliverDue(path.join(stateHome, 'queue-draft'), { subject });
    expect(scheduled.draftMessageId).toBeTruthy();
    await expect(
      services.imapService.getEmail(
        TEST_ACCOUNT_NAME,
        scheduled.draftMessageId ?? '',
        scheduled.draftMailbox ?? '',
      ),
    ).rejects.toThrow(/not found in Drafts/);
  });

  it('should deliver a scheduled email with a Message-ID built from its schedule id', async () => {
    const subject = `message-id-${Date.now()}`;
    const { id, email } = await deliverDue(path.join(stateHome, 'queue-message-id'), { subject });
    expect(email.messageId).toBe(`<${id}@localhost>`);
  });

  it('should deliver a scheduled reply with its In-Reply-To and References headers', async () => {
    const subject = `Re: thread-${Date.now()}`;
    const { email } = await deliverDue(path.join(stateHome, 'queue-reply'), {
      subject,
      inReplyTo: '<parent@localhost>',
      references: ['<root@localhost>', '<parent@localhost>'],
    });
    // GreenMail leaves In-Reply-To out of ENVELOPE, so inReplyTo comes from the fetched header.
    expect([email.inReplyTo, email.headers.references]).toEqual([
      '<parent@localhost>',
      '<root@localhost> <parent@localhost>',
    ]);
  });
});
