import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { TestServices } from './helpers/index.js';
import {
  buildSecondTestAccount,
  buildTestAccount,
  createTestServices,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

describe('Email Send Operations', () => {
  let services: TestServices;
  // RFC 2047 keeps the quotes escaped even on GreenMail, which loses them in ASCII ENVELOPEs.
  const account = buildTestAccount({ fullName: 'Jó "JJ" Doe \\' });
  const account2 = buildSecondTestAccount();

  beforeAll(async () => {
    services = createTestServices(account, account2);
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // send_email
  // ---------------------------------------------------------------------------

  describe('sendEmail', () => {
    it('should send a plain text email', async () => {
      const result = await services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'Plain text test',
        body: 'Hello Bob, this is a test.',
      });

      expect(result).toBeDefined();
      expect(result.messageId).toBeTruthy();
    });

    it('should send an HTML email', async () => {
      const result = await services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'HTML test',
        body: '<h1>Hello</h1><p>HTML email</p>',
        html: true,
      });

      expect(result.messageId).toBeTruthy();
    });

    it('should send with CC recipients', async () => {
      const result = await services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        cc: ['alice@localhost'],
        subject: 'CC test',
        body: 'Email with CC',
      });

      expect(result.messageId).toBeTruthy();
    });

    it('should deliver the sender name with its quotes and trailing backslash intact', async () => {
      await services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'Delivery verification test',
        body: 'This should appear in Bob inbox',
      });

      await waitForDelivery('Delivery verification test', { user: 'bob' });

      const result = await services.imapService.listEmails('integration-2', {
        subject: 'Delivery verification test',
      });

      expect(result.items[0]?.from).toEqual({ address: account.email, name: account.fullName });
    });

    it('should deliver a file attachment read from the working directory', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-out-'));
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
      const marker = `payload-${Date.now()}`;
      try {
        const file = path.join(dir, 'note.txt');
        await fs.writeFile(file, marker);
        await services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
          to: ['bob@localhost'],
          subject: `Attachment delivery ${marker}`,
          body: 'See attached',
          attachments: [{ path: file, filename: 'note.txt', contentType: 'text/plain' }],
        });

        await waitForDelivery(`Attachment delivery ${marker}`, { user: 'bob' });

        const list = await services.imapService.listEmails('integration-2', {
          subject: `Attachment delivery ${marker}`,
        });
        expect(list.items.length).toBeGreaterThanOrEqual(1);

        const downloaded = await services.imapService.downloadAttachment(
          'integration-2',
          list.items[0].id,
          'INBOX',
          'note.txt',
        );
        expect(Buffer.from(downloaded.contentBase64, 'base64').toString('utf8')).toBe(marker);
      } finally {
        cwdSpy.mockRestore();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('should refuse an attachment path outside the working directory', async () => {
      const outside = path.join(os.tmpdir(), `mailoo-outside-${Date.now()}.txt`);
      await fs.writeFile(outside, 'outside-marker');
      try {
        await expect(
          services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
            to: ['bob@localhost'],
            subject: 'Outside attachment',
            body: 'Should not send',
            attachments: [{ path: outside }],
          }),
        ).rejects.toThrow(/not allowed/);
      } finally {
        await fs.unlink(outside);
      }
    });

    it('should refuse an http attachment path without fetching it', async () => {
      const hits: string[] = [];
      const server = http.createServer((req, res) => {
        hits.push(req.url ?? '');
        res.end('remote-secret');
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const { port } = server.address() as AddressInfo;
      try {
        await expect(
          services.smtpService.sendEmail(TEST_ACCOUNT_NAME, {
            to: ['bob@localhost'],
            subject: 'Remote attachment',
            body: 'Should not send',
            attachments: [{ path: `http://127.0.0.1:${port}/secret` }],
          }),
        ).rejects.toThrow(/local file/);
        expect(hits).toEqual([]);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
    });
  });

  // ---------------------------------------------------------------------------
  // reply_email
  // ---------------------------------------------------------------------------

  describe('replyToEmail', () => {
    it('should reply to an email with proper threading', async () => {
      // Send original email from bob to test
      await services.smtpService.sendEmail('integration-2', {
        to: ['test@localhost'],
        subject: 'Reply test original',
        body: 'Please reply to this.',
      });

      await waitForDelivery('Reply test original');

      // Find the email in test's inbox
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Reply test original',
      });
      expect(list.items.length).toBeGreaterThanOrEqual(1);

      const emailId = list.items[0].id;

      // Reply
      const reply = await services.smtpService.replyToEmail(TEST_ACCOUNT_NAME, {
        emailId,
        body: 'This is my reply.',
      });

      expect(reply.messageId).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------------
  // forward_email
  // ---------------------------------------------------------------------------

  describe('forwardEmail', () => {
    it('should forward to the selected To and Cc recipients and preserve their roles', async () => {
      const subject = 'Forward test original';
      await services.smtpService.sendEmail(account2.name, {
        to: [account.email],
        subject,
        body: 'Please forward this.',
      });

      await waitForDelivery(subject);
      const original = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
      const fwd = await services.smtpService.forwardEmail(TEST_ACCOUNT_NAME, {
        emailId: original.items[0].id,
        to: ['alice@localhost'],
        cc: [account.email],
        body: 'FYI, see below.',
      });

      const forwardedSubject = `Fwd: ${subject}`;
      await waitForDelivery(forwardedSubject, { user: 'alice' });
      await waitForDelivery(forwardedSubject);
      const copies = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: forwardedSubject,
      });
      const copy = await services.imapService.getEmail(TEST_ACCOUNT_NAME, copies.items[0].id);
      expect(copy).toMatchObject({
        messageId: fwd.messageId,
        to: [{ address: 'alice@localhost' }],
        cc: [{ address: account.email }],
      });
    });
  });
});
