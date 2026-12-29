import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import createServer from '../server.js';
import { MAX_HEADER_LINE_OCTETS, relayHeaders } from '../test-support/mail-headers.js';
import registerEmailsTools from '../tools/emails.tool.js';
import type { TestServices } from './helpers/index.js';
import {
  buildTestAccount,
  createTestServices,
  seedEmail,
  seedEmails,
  seedThread,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

/**
 * imapflow runs one command at a time, so an IMAP command issued inside an open
 * FETCH loop never starts and the call hangs until the 300 s socket timeout.
 * 10 s is far above a healthy get_thread on GreenMail and keeps that red fast.
 */
const GET_THREAD_TIMEOUT_MS = 10_000;

interface TextToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
}

function isTextToolResult(result: unknown): result is TextToolResult {
  if (typeof result !== 'object' || result === null || !('content' in result)) return false;
  return Array.isArray(result.content);
}

function hasSeen(flags: string[]): boolean {
  return flags.some((flag) => flag.toLowerCase() === '\\seen');
}

async function fetchFlags(services: TestServices, emailId: string): Promise<string[]> {
  const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
  const lock = await client.getMailboxLock('INBOX');
  try {
    const msg = await client.fetchOne(emailId, { flags: true }, { uid: true });
    if (!msg || typeof msg !== 'object') {
      throw new Error(`FETCH FLAGS returned nothing for UID ${emailId}`);
    }
    const flags = 'flags' in msg ? msg.flags : undefined;
    return [...(flags ?? [])].map(String);
  } finally {
    lock.release();
  }
}

describe('Email Read Operations', () => {
  let services: TestServices;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());

    // Seed emails for read tests
    await seedEmails(5);
    await seedEmail({ from: 'alice@localhost', subject: 'From Alice' });
    await seedEmail({ from: 'bob@localhost', subject: 'Flagged email' });
    await seedThread(3, { subject: 'Discussion Topic' });
    await waitForDelivery('Test Email', { count: 5 });
    await waitForDelivery('From Alice');
    await waitForDelivery('Flagged email');
    // seedThread alternates the recipient, so test receives messages 1 and 3.
    await waitForDelivery('Discussion Topic', { count: 2 });
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // list_mailboxes
  // ---------------------------------------------------------------------------

  describe('listMailboxes', () => {
    it('should list mailboxes including INBOX', async () => {
      const mailboxes = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      expect(mailboxes).toBeInstanceOf(Array);
      const inbox = mailboxes.find((m) => m.path === 'INBOX');
      expect(inbox).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // list_emails
  // ---------------------------------------------------------------------------

  describe('listEmails', () => {
    it('should list emails with pagination', async () => {
      const result = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        mailbox: 'INBOX',
        page: 1,
        pageSize: 3,
      });

      expect(result.items).toHaveLength(3);
      expect(result.total).toBeGreaterThanOrEqual(5);
      expect(result.hasMore).toBe(true);
    });

    it('should filter emails by sender', async () => {
      const result = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        from: 'alice@localhost',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      for (const email of result.items) {
        expect(email.from.address).toContain('alice');
      }
    });

    it('should filter emails by subject', async () => {
      const result = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'From Alice',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      expect(result.items[0].subject).toContain('Alice');
    });
  });

  // ---------------------------------------------------------------------------
  // get_email
  // ---------------------------------------------------------------------------

  describe('getEmail', () => {
    it('should fetch full email content', async () => {
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 1 });
      const emailId = list.items[0].id;

      const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, emailId);

      expect(email).toBeDefined();
      expect(email.id).toBe(emailId);
      expect(email.subject).toBeTruthy();
      expect(email.from).toBeDefined();
      expect(email.messageId).toBeTruthy();
    });

    describe('attachment size', () => {
      const ATTACHMENT_BYTES = 200_000;
      /** nodemailer's 76-column CRLF body decodes to within 3 bytes of the estimate (imap.service.attachment-sizes.test.ts). */
      const ESTIMATE_TOLERANCE_BYTES = 3;
      const FILENAME = 'próbka-ąę.bin';
      const subject = 'Attachment size is the decoded size';

      async function seededEmailId(): Promise<string> {
        const found = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
        if (found.items.length === 0)
          throw new Error(`no delivered message with subject "${subject}"`);
        return found.items[0].id;
      }

      beforeAll(async () => {
        await seedEmail({
          subject,
          attachments: [
            {
              filename: FILENAME,
              content: Buffer.from(
                Uint8Array.from({ length: ATTACHMENT_BYTES }, (_, i) => (i * 131 + 7) % 256),
              ),
              contentType: 'application/octet-stream',
            },
          ],
        });
        await waitForDelivery(subject);
      });

      it('should report the decoded size of a base64 attachment within the estimate tolerance', async () => {
        const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, await seededEmailId());

        const [attachment] = email.attachments;

        expect(Math.abs((attachment?.size ?? 0) - ATTACHMENT_BYTES)).toBeLessThanOrEqual(
          ESTIMATE_TOLERANCE_BYTES,
        );
      });

      it('should flag the size of a base64 attachment as an estimate', async () => {
        const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, await seededEmailId());

        expect(email.attachments.map((a) => [a.filename, a.sizeIsEstimate])).toStrictEqual([
          [FILENAME, true],
        ]);
      });

      it('should print the decoded size with a tilde in the get_email text', async () => {
        const emailId = await seededEmailId();
        const server = createServer();
        registerEmailsTools(server, services.imapService, true);
        const mcp = new Client({ name: 'mailoo-attachment-size', version: '0.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([mcp.connect(clientTransport), server.connect(serverTransport)]);
        try {
          const result = await mcp.callTool({
            name: 'get_email',
            arguments: { account: TEST_ACCOUNT_NAME, emailId, mailbox: 'INBOX' },
          });
          if (!isTextToolResult(result)) throw new Error('tool result has no text content');
          const line = result.content[0]?.text?.split('\n').find((l) => l.startsWith('📎'));

          expect(line).toBe(`📎 Attachments: ${FILENAME} (application/octet-stream, ~195.3KB)`);
        } finally {
          await Promise.allSettled([mcp.close(), server.close()]);
        }
      });
    });
  });

  // ---------------------------------------------------------------------------
  // preview of received mail
  // ---------------------------------------------------------------------------

  describe('preview', () => {
    const POLISH = 'Zażółć gęślą jaźń';
    const QP_UTF8 = 'Za=C5=BC=C3=B3=C5=82=C4=87 g=C4=99=C5=9Bl=C4=85 ja=C5=BA=C5=84';
    const QP_ISO_8859_2 = 'Za=BF=F3=B3=E6 g=EA=B6l=B1 ja=BC=F1';
    const RELAYED = 'Pchnąć w tę łódź jeża';
    const ALTERNATIVE = 'Źdźbło żyta w łódce';
    const QP_RELAYED = 'Pchn=C4=85=C4=87 w t=C4=99 =C5=82=C3=B3d=C5=BA je=C5=BCa';
    /** More than the 4096 octets a preview reads, in headers alone: no cut from the start of the message reaches the body. */
    const RELAYED_HEADER_OCTETS = 8192;
    const mailbox = `Preview-${process.pid}`;

    function rawMessage(subject: string, contentHeaders: string[], body: string, extra = '') {
      const header = [
        'From: Alice Example <alice@example.test>',
        'To: Bob Example <bob@example.test>',
        `Subject: ${subject}`,
        'Date: Tue, 27 Oct 2026 09:12:44 +0000',
        `Message-ID: <${subject.replace(/\W+/g, '-')}@example.test>`,
        'MIME-Version: 1.0',
        ...(extra ? [extra] : []),
        ...contentHeaders,
      ].join('\r\n');
      return Buffer.from(`${header}\r\n\r\n${body}\r\n`);
    }

    function singlePart(
      subject: string,
      charset: string,
      encoding: string,
      body: string,
      extra = '',
    ) {
      return rawMessage(
        subject,
        [
          `Content-Type: text/plain; charset="${charset}"`,
          `Content-Transfer-Encoding: ${encoding}`,
        ],
        body,
        extra,
      );
    }

    function relayedMessage(subject: string) {
      const raw = singlePart(
        subject,
        'utf-8',
        'quoted-printable',
        QP_RELAYED,
        relayHeaders(RELAYED_HEADER_OCTETS),
      );
      const text = raw.toString('latin1');
      const headerOctets = text.indexOf('\r\n\r\n');
      const longestLine = Math.max(
        ...text
          .slice(0, headerOctets)
          .split('\r\n')
          .map((l) => l.length),
      );
      if (headerOctets <= RELAYED_HEADER_OCTETS || longestLine > MAX_HEADER_LINE_OCTETS) {
        throw new Error(`header block ${headerOctets} octets, longest line ${longestLine}`);
      }
      return raw;
    }

    const fixtures: { subject: string; raw: Buffer; preview: string }[] = [
      {
        subject: 'Preview quoted-printable UTF-8',
        raw: singlePart('Preview quoted-printable UTF-8', 'utf-8', 'quoted-printable', QP_UTF8),
        preview: POLISH,
      },
      {
        subject: 'Preview behind relay headers',
        raw: relayedMessage('Preview behind relay headers'),
        preview: RELAYED,
      },
      {
        subject: 'Preview quoted-printable ISO-8859-2',
        raw: singlePart(
          'Preview quoted-printable ISO-8859-2',
          'iso-8859-2',
          'quoted-printable',
          QP_ISO_8859_2,
        ),
        preview: POLISH,
      },
      {
        subject: 'Preview multipart/alternative base64',
        raw: rawMessage(
          'Preview multipart/alternative base64',
          ['Content-Type: multipart/alternative; boundary="b1"'],
          [
            '--b1',
            'Content-Type: text/plain; charset="utf-8"',
            'Content-Transfer-Encoding: base64',
            '',
            Buffer.from(ALTERNATIVE).toString('base64'),
            '--b1',
            'Content-Type: text/html; charset="utf-8"',
            '',
            '<p>HTML version</p>',
            '--b1--',
          ].join('\r\n'),
        ),
        preview: ALTERNATIVE,
      },
    ];

    beforeAll(async () => {
      const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
      await client.mailboxCreate(mailbox);
      for (const { raw } of fixtures) {
        // eslint-disable-next-line no-await-in-loop
        await client.append(mailbox, raw, [], new Date('2026-10-27T09:12:44Z'));
      }
    });

    afterAll(async () => {
      const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
      await client.mailboxDelete(mailbox);
    });

    it.each(fixtures.map(({ subject, preview }) => [subject, preview]))(
      'should show the decoded text of "%s" when listed and when searched',
      async (subject, preview) => {
        const listed = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { mailbox });
        const searched = await services.imapService.searchEmails(TEST_ACCOUNT_NAME, '', {
          mailbox,
        });
        const previewIn = ({ items }: typeof listed) =>
          items.find((item) => item.subject === subject)?.preview;

        expect({ listed: previewIn(listed), searched: previewIn(searched) }).toEqual({
          listed: preview,
          searched: preview,
        });
      },
    );
  });

  // ---------------------------------------------------------------------------
  // get_email_flags (status)
  // ---------------------------------------------------------------------------

  describe('getEmailFlags', () => {
    it('should return read/flag/label state', async () => {
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 1 });
      const emailId = list.items[0].id;

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);

      expect(flags).toBeDefined();
      expect(typeof flags.seen).toBe('boolean');
      expect(typeof flags.flagged).toBe('boolean');
      expect(typeof flags.answered).toBe('boolean');
      expect(flags.labels).toBeInstanceOf(Array);
    });
  });

  // ---------------------------------------------------------------------------
  // search_emails
  // ---------------------------------------------------------------------------

  describe('searchEmails', () => {
    it('should search by keyword', async () => {
      const result = await services.imapService.searchEmails(TEST_ACCOUNT_NAME, 'Alice');

      expect(result.items.length).toBeGreaterThanOrEqual(1);
    });

    it('should return empty for non-matching query', async () => {
      const result = await services.imapService.searchEmails(
        TEST_ACCOUNT_NAME,
        'xyznonexistent12345',
      );

      expect(result.items).toHaveLength(0);
    });

    // imapflow left the date out, so the answer held mail of every date.
    it('should refuse a before it cannot read instead of answering without it', async () => {
      const search = services.imapService.searchEmails(TEST_ACCOUNT_NAME, 'Flagged', {
        before: '31.12.2020',
      });

      await expect(search).rejects.toThrow('before must be an ISO 8601 date');
    });

    // A server answers BAD to LARGER 10.24, which reads as no match.
    it('should find a message by a size that is not a whole number of octets', async () => {
      const result = await services.imapService.searchEmails(TEST_ACCOUNT_NAME, 'Flagged', {
        largerThan: 0.01,
      });

      expect(result.total).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // get_thread
  // ---------------------------------------------------------------------------

  describe('getThread', () => {
    it(
      'should return every thread message with its text body',
      async () => {
        const subject = 'Thread bodies after the fetch loop';
        const first = await seedEmail({ from: 'alice@localhost', subject, text: 'thread-body-1' });
        const second = await seedEmail({
          from: 'bob@localhost',
          subject: `Re: ${subject}`,
          text: 'thread-body-2',
          inReplyTo: first,
          references: [first],
        });
        const third = await seedEmail({
          from: 'alice@localhost',
          subject: `Re: ${subject}`,
          text: 'thread-body-3',
          inReplyTo: second,
          references: [first, second],
        });
        await waitForDelivery(subject, { count: 3 });

        const thread = await services.imapService.getThread(TEST_ACCOUNT_NAME, third);

        const bodies = thread.messages.map((m) => m.bodyText?.trim()).sort();
        expect(bodies).toEqual(['thread-body-1', 'thread-body-2', 'thread-body-3']);
      },
      GET_THREAD_TIMEOUT_MS,
    );

    // Some clients set only In-Reply-To on a reply, so the thread links one hop per message.
    it(
      'should find every reply of an In-Reply-To chain asked for by its root',
      async () => {
        const subject = 'In-Reply-To chain asked for by its root';
        const first = await seedEmail({ from: 'alice@localhost', subject, text: 'chain-body-1' });
        const second = await seedEmail({
          from: 'bob@localhost',
          subject: `Re: ${subject}`,
          text: 'chain-body-2',
          inReplyTo: first,
        });
        await seedEmail({
          from: 'alice@localhost',
          subject: `Re: ${subject}`,
          text: 'chain-body-3',
          inReplyTo: second,
        });
        await waitForDelivery(subject, { count: 3 });

        const thread = await services.imapService.getThread(TEST_ACCOUNT_NAME, first);

        const bodies = thread.messages.map((m) => m.bodyText?.trim()).sort();
        expect(bodies).toEqual(['chain-body-1', 'chain-body-2', 'chain-body-3']);
      },
      GET_THREAD_TIMEOUT_MS,
    );
  });

  // ---------------------------------------------------------------------------
  // extract_contacts
  // ---------------------------------------------------------------------------

  describe('extractContacts', () => {
    it('should extract contacts from mailbox', async () => {
      const { contacts } = await services.imapService.extractContacts(TEST_ACCOUNT_NAME);

      expect(contacts).toBeInstanceOf(Array);
      // GreenMail may not expose envelope data for extractContacts — allow empty
    });
  });

  // ---------------------------------------------------------------------------
  // get_email_stats
  // ---------------------------------------------------------------------------

  describe('getEmailStats', () => {
    it('should return mailbox statistics', async () => {
      const stats = await services.imapService.getEmailStats(TEST_ACCOUNT_NAME, 'INBOX', 'week');

      expect(stats).toBeDefined();
      expect(stats.totalReceived).toBeGreaterThanOrEqual(5);
      expect(stats.period).toBe('week');
    });
  });

  describe('get_email markRead when read_only', () => {
    it('should leave \\Seen unset when read_only get_email is called with markRead', async () => {
      const subject = 'Read-only markRead leaves unseen';
      await seedEmail({ subject });
      await waitForDelivery(subject);
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
      expect(list.items.length).toBeGreaterThanOrEqual(1);
      const emailId = list.items[0].id;
      expect(hasSeen(await fetchFlags(services, emailId))).toBe(false);

      const server = createServer();
      registerEmailsTools(server, services.imapService, true);
      const mcp = new Client({ name: 'mailoo-read-only-mark', version: '0.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(clientTransport), server.connect(serverTransport)]);
      try {
        const result = await mcp.callTool({
          name: 'get_email',
          arguments: {
            account: TEST_ACCOUNT_NAME,
            emailId,
            mailbox: 'INBOX',
            markRead: true,
          },
        });
        if (!isTextToolResult(result)) throw new Error('tool result has no text content');
        expect(result.isError).not.toBe(true);
        expect(result.content[0]?.text).toContain(subject);
      } finally {
        await Promise.allSettled([mcp.close(), server.close()]);
      }

      // get_email fetches with BODY.PEEK, so \Seen here would come from markRead.
      expect(hasSeen(await fetchFlags(services, emailId))).toBe(false);
    });
  });
});
