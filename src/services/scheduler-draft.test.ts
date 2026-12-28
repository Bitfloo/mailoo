import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createService } from '../test-support/scheduler-fixtures.js';

const SEND_AT = '2028-01-16T00:00:00.000Z';
const HTML_BODY = { body: '<p>The figures are attached.</p>', html: true };

/** schedule() requires a future send time, so advance the clock only after it queues the email. */
async function withScheduledDraft(
  content: { body: string; html?: boolean },
  body: (under: ReturnType<typeof createService>) => Promise<void>,
  draft: { id: number; uidValidity?: string } = { id: 42, uidValidity: '123' },
): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
  const queueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-draft-'));
  try {
    const under = createService(queueDir);
    under.imap.saveDraft.mockResolvedValue({ ...draft, mailbox: '[Gmail]/Drafts' });
    await under.service.schedule('personal', {
      to: ['to@example.com'],
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      subject: 'Quarterly numbers',
      ...content,
      sendAt: SEND_AT,
    });
    vi.setSystemTime(new Date('2028-01-17T00:00:00.000Z'));
    await body(under);
  } finally {
    await fs.rm(queueDir, { recursive: true, force: true });
  }
}

describe('scheduled email IMAP draft', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should save a draft with the scheduled recipients, body, cc and html flag under a subject naming the send time', async () => {
    await withScheduledDraft(HTML_BODY, async ({ imap }) => {
      expect(imap.saveDraft.mock.calls).toEqual([
        [
          'personal',
          {
            to: ['to@example.com'],
            subject: `[Scheduled: ${new Date(SEND_AT).toLocaleString()}] Quarterly numbers`,
            body: '<p>The figures are attached.</p>',
            cc: ['cc@example.com'],
            html: true,
          },
        ],
      ]);
    });
  });

  it('should save the draft with no html flag when the email is scheduled without one', async () => {
    await withScheduledDraft({ body: 'The figures are attached.' }, async ({ imap }) => {
      expect(imap.saveDraft.mock.calls).toEqual([
        [
          'personal',
          {
            to: ['to@example.com'],
            subject: `[Scheduled: ${new Date(SEND_AT).toLocaleString()}] Quarterly numbers`,
            body: 'The figures are attached.',
            cc: ['cc@example.com'],
            html: undefined,
          },
        ],
      ]);
    });
  });

  it('should persist the APPEND identity in the pending queue', async () => {
    await withScheduledDraft(HTML_BODY, async ({ service }) => {
      expect(await service.list()).toMatchObject([
        { draftMessageId: '42', draftMailbox: '[Gmail]/Drafts', draftUidValidity: '123' },
      ]);
    });
  });

  it('should use the UIDVALIDITY saved at APPEND when deleting a sent draft', async () => {
    await withScheduledDraft(HTML_BODY, async ({ imap, smtp, service }) => {
      await service.checkAndSend();
      expect({
        sends: smtp.sendEmail.mock.calls.length,
        deletes: imap.deleteEmail.mock.calls,
      }).toEqual({ sends: 1, deletes: [['personal', '42', '[Gmail]/Drafts', false, '123']] });
    });
  });

  it.each([{ id: 0 }, { id: 42 }, { id: 42, uidValidity: '0' }, { id: 0, uidValidity: '123' }])(
    'should send once and keep the draft when APPEND lacks a usable identity (%j)',
    async (draft) => {
      await withScheduledDraft(
        HTML_BODY,
        async ({ imap, smtp, service }) => {
          const first = await service.checkAndSend();
          const second = await service.checkAndSend();
          expect({
            sent: [first.sent, second.sent],
            sends: smtp.sendEmail.mock.calls.length,
            deletes: imap.deleteEmail.mock.calls,
          }).toEqual({ sent: [1, 0], sends: 1, deletes: [] });
        },
        draft,
      );
    },
  );

  it('should count the email sent and not send it again when deleting its draft fails', async () => {
    await withScheduledDraft(HTML_BODY, async ({ imap, smtp, service }) => {
      imap.deleteEmail.mockRejectedValueOnce(new Error('IMAP connection lost'));
      const first = await service.checkAndSend();
      const second = await service.checkAndSend();
      expect({ first, second, sends: smtp.sendEmail.mock.calls.length }).toEqual({
        first: { sent: 1, failed: 0, deferred: 0, errors: [] },
        second: { sent: 0, failed: 0, deferred: 0, errors: [] },
        sends: 1,
      });
    });
  });
});
