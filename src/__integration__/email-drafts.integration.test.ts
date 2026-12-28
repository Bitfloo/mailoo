import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { TestServices } from './helpers/index.js';
import {
  buildTestAccount,
  createTestServices,
  TEST_ACCOUNT_NAME,
  TEST_EMAIL,
  waitForDelivery,
} from './helpers/index.js';

/**
 * GreenMail behind a proxy that closes the connection once `cut()` was called and a request for
 * the text of a message comes by, as a network drop at that moment would.
 */
async function startDroppingImap(host: string, port: number) {
  let armed = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(port, host);
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    [client, upstream].forEach((socket) => {
      socket.on('error', drop);
      socket.on('close', drop);
    });
    upstream.on('data', (data) => client.write(data));
    client.on('data', (data) => {
      if (armed && data.toString('latin1').includes('BODY.PEEK[TEXT]')) {
        armed = false;
        drop();
      } else {
        upstream.write(data);
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    cut: () => {
      armed = true;
    },
    close: () => server.close(),
  };
}

describe('Email Draft Operations', () => {
  let services: TestServices;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());
    // GreenMail does not auto-create Drafts — create it explicitly
    try {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'Drafts');
    } catch {
      // Already exists, ignore
    }
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // save_draft
  // ---------------------------------------------------------------------------

  describe('saveDraft', () => {
    it('should save a draft to Drafts folder', async () => {
      const result = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'Draft test',
        body: 'This is a draft.',
      });

      expect(result).toBeDefined();
      expect(result.id).toBeTruthy();
      expect(result.mailbox).toBeTruthy();
    });

    it('should save a draft without recipients', async () => {
      const result = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: [],
        subject: 'Empty draft',
        body: 'Draft with no recipients.',
      });

      expect(result.id).toBeTruthy();
    });

    it('should save a draft attachment read from the working directory', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-out-'));
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
      const marker = `draft-payload-${Date.now()}`;
      try {
        const file = path.join(dir, 'note.txt');
        await fs.writeFile(file, marker);
        const result = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
          to: ['bob@localhost'],
          subject: `Draft attachment ${marker}`,
          body: 'See attached',
          attachments: [{ path: file, filename: 'note.txt', contentType: 'text/plain' }],
        });

        const downloaded = await services.imapService.downloadAttachment(
          TEST_ACCOUNT_NAME,
          String(result.id),
          result.mailbox,
          'note.txt',
        );
        expect(Buffer.from(downloaded.contentBase64, 'base64').toString('utf8')).toBe(marker);
      } finally {
        cwdSpy.mockRestore();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('should refuse a draft attachment path outside the working directory', async () => {
      const outside = path.join(os.tmpdir(), `mailoo-draft-outside-${Date.now()}.txt`);
      await fs.writeFile(outside, 'outside-marker');
      try {
        await expect(
          services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
            to: ['bob@localhost'],
            subject: 'Outside draft attachment',
            body: 'Should not save',
            attachments: [{ path: outside }],
          }),
        ).rejects.toThrow(/not allowed/);
      } finally {
        await fs.unlink(outside);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // send_draft
  // ---------------------------------------------------------------------------

  describe('sendDraft', () => {
    it('should send a saved draft and remove it', async () => {
      // First save a draft
      const draft = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'Draft to send',
        body: 'This draft will be sent.',
      });

      // Send the draft
      const result = await services.smtpService.sendDraft(
        TEST_ACCOUNT_NAME,
        draft.id,
        draft.mailbox,
      );

      expect(result.messageId).toBeTruthy();

      await waitForDelivery('Draft to send', { user: 'bob' });
    });

    it('should deliver a saved draft to its Bcc recipient without naming them in the mail', async () => {
      const subject = `Draft with Bcc ${Date.now()}`;
      const draft = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: [TEST_EMAIL],
        bcc: ['bob@localhost'],
        subject,
        body: 'Copied in quietly.',
      });

      await services.smtpService.sendDraft(TEST_ACCOUNT_NAME, draft.id, draft.mailbox);

      await Promise.all([waitForDelivery(subject), waitForDelivery(subject, { user: 'bob' })]);
      const { items } = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
      const { source } = await services.imapService.exportEmail(
        TEST_ACCOUNT_NAME,
        items[0].id,
        'INBOX',
        65_536,
      );
      expect(source.toString()).not.toContain('bob@localhost');
    });

    // A blank mail went out and the only copy of the text was deleted.
    it('should keep the draft and send nothing when the connection drops while its text is read', async () => {
      const account = buildTestAccount();
      const proxy = await startDroppingImap(account.imap.host, account.imap.port);
      const dropping = createTestServices({
        ...account,
        imap: { ...account.imap, host: '127.0.0.1', port: proxy.port },
      });
      try {
        const subject = `Dropped draft ${Date.now()}`;
        const draft = await dropping.imapService.saveDraft(TEST_ACCOUNT_NAME, {
          to: ['test@localhost'],
          subject,
          body: 'Our final price is 900 EUR.',
        });
        proxy.cut();

        const outcome = await dropping.smtpService
          .sendDraft(TEST_ACCOUNT_NAME, draft.id, draft.mailbox)
          .then(
            () => 'sent',
            () => 'refused',
          );

        const matching = async (mailbox: string) =>
          (await services.imapService.listEmails(TEST_ACCOUNT_NAME, { mailbox, subject })).total;
        expect({
          outcome,
          drafts: await matching(draft.mailbox),
          inbox: await matching('INBOX'),
        }).toEqual({ outcome: 'refused', drafts: 1, inbox: 0 });
      } finally {
        await dropping.connections.closeAll();
        proxy.close();
      }
    });

    /** Sends a draft with these MIME parts, as another mail client stored it. Returns the source of the mail that arrives. */
    async function sendForeignDraft(parts: string[]): Promise<string> {
      const subject = `Foreign draft ${Date.now()}`;
      const source = [
        `From: ${TEST_EMAIL}`,
        `To: ${TEST_EMAIL}`,
        `Subject: ${subject}`,
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary=b',
        '',
        ...parts.flatMap((part) => ['--b', part]),
        '--b--',
        '',
      ].join('\r\n');
      const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
      const appended = await client.append('Drafts', Buffer.from(source), ['\\Draft']);
      const uid = appended ? appended.uid : undefined;
      if (!uid) throw new Error('GreenMail returned no UID for the draft');

      await services.smtpService.sendDraft(TEST_ACCOUNT_NAME, uid, 'Drafts');

      await waitForDelivery(subject);
      const { items } = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
      const [{ id }] = items;
      const sent = await services.imapService.exportEmail(TEST_ACCOUNT_NAME, id, 'INBOX', 65_536);
      return sent.source.toString();
    }

    const file = (type: string, disposition: string, content: string, ...headers: string[]) =>
      [
        `Content-Type: ${type}`,
        `Content-Disposition: ${disposition}`,
        ...headers,
        'Content-Transfer-Encoding: base64',
        '',
        btoa(content),
      ].join('\r\n');

    // Mail clients store a signature logo, and some store files, as inline parts. They were
    // missing from the sent mail, and the draft that still held them was deleted.
    it('should send the inline image and the inline file of a draft', async () => {
      const source = await sendForeignDraft([
        'Content-Type: text/html\r\n\r\n<p>Offer</p><img src="cid:logo@example.com">',
        file(
          'image/png',
          'inline; filename=logo.png',
          'logo-bytes',
          'Content-ID: <logo@example.com>',
        ),
        file('application/pdf', 'inline; filename=offer.pdf', 'offer-bytes'),
      ]);

      expect({
        logoId: /^Content-Id: <logo@example\.com>/im.test(source),
        logo: source.includes(btoa('logo-bytes')),
        offer: source.includes(btoa('offer-bytes')),
      }).toEqual({ logoId: true, logo: true, offer: true });
    });

    it('should send both attachments of a draft when they share a name', async () => {
      const source = await sendForeignDraft([
        'Content-Type: text/plain\r\n\r\nTwo scans',
        file('image/png', 'attachment; filename=scan.png', 'first-scan'),
        file('image/png', 'attachment; filename=scan.png', 'second-scan'),
      ]);

      expect(
        ['first-scan', 'second-scan'].filter((content) => source.includes(btoa(content))),
      ).toEqual(['first-scan', 'second-scan']);
    });

    it('should send a draft with an empty body', async () => {
      const subject = `Subject only ${Date.now()}`;
      const draft = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject,
        body: '',
      });

      await services.smtpService.sendDraft(TEST_ACCOUNT_NAME, draft.id, draft.mailbox);

      await waitForDelivery(subject, { user: 'bob' });
    });
  });
});
