import { Readable } from 'node:stream';

import { attachmentNode } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager as createImapConnections,
  createMockImapClient,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import { createMockRateLimiter, createMockTransport } from '../test-support/smtp-harness.js';
import ImapService, { FALLBACK_SOURCE_MAX_BYTES, TEXT_PART_MAX_BYTES } from './imap.service.js';
import { MAX_OUTGOING_ATTACHMENT_BYTES } from './outgoing-attachments.js';
import SmtpService from './smtp.service.js';

vi.mock('../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

/** A plain-text draft as imapflow fetches it. */
const draft = {
  uid: 42,
  envelope: {
    subject: 'Offer',
    from: [{ address: 'test@example.com' }],
    to: [{ address: 'client@example.com' }],
  },
  flags: new Set(['\\Draft']),
  bodyStructure: { type: 'text/plain', encoding: '7bit', size: 26 },
};

const alternative = {
  type: 'multipart/alternative',
  childNodes: [
    { part: '1', type: 'text/plain', encoding: '7bit', size: 26 },
    { part: '2', type: 'text/html', encoding: '7bit', size: 40 },
  ],
};

const content = (text: string) => ({ content: Readable.from([Buffer.from(text)]) });

describe('SmtpService, the text of a stored message it sends on', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let transport: ReturnType<typeof createMockTransport>;
  let service: SmtpService;

  beforeEach(() => {
    client = createMockImapClient();
    Object.assign(client, { mailbox: { path: 'Drafts', uidValidity: 11n } });
    client.fetchAll.mockResolvedValue([{ seq: 1, uid: 42 }]);
    transport = createMockTransport();
    const connections = createImapConnections(client);
    connections.getSmtpTransport.mockResolvedValue(transport);
    service = new SmtpService(
      connections,
      createMockRateLimiter(true),
      new ImapService(connections),
      false,
    );
  });

  async function outcomeOf(send: Promise<unknown>) {
    const error = await send.then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    return {
      error,
      sent: transport.sendMail.mock.calls.length,
      deleted: client.messageDelete.mock.calls.length,
    };
  }

  it.each([
    [
      'the connection was lost',
      () => client.download.mockRejectedValue(new Error('Connection not available')),
      'Connection not available',
    ],
    [
      'the server returned nothing for it',
      () => client.download.mockResolvedValue({}),
      'The server returned no content for text part 1 of email 42',
    ],
    [
      'it is longer than the part ceiling',
      () => client.download.mockResolvedValue(content('a'.repeat(TEXT_PART_MAX_BYTES + 1))),
      'The text of email 42 is over 8388608 bytes and would be sent cut',
    ],
  ])('should neither send nor delete a draft when %s', async (_case, serve, error) => {
    fetchOneByUid(client, draft);
    serve();

    expect(await outcomeOf(service.sendDraft('test', 42, 'Drafts'))).toEqual({
      error,
      sent: 0,
      deleted: 0,
    });
  });

  it('should neither send nor delete a draft when only its HTML part could not be read', async () => {
    fetchOneByUid(client, { ...draft, bodyStructure: alternative });
    client.download.mockImplementation(async (_uid: string, part: string) => {
      if (part === '2') throw new Error('Connection not available');
      return content('Our final price is 900 EUR.');
    });

    expect(await outcomeOf(service.sendDraft('test', 42, 'Drafts'))).toEqual({
      error: 'Connection not available',
      sent: 0,
      deleted: 0,
    });
  });

  // Without a text part to point at, the text is looked for in the first 64 KiB of the source.
  it.each([
    ['is refused', false, 'The server returned no source for email 42'],
    [
      'fills the entire source window',
      {
        uid: 42,
        source: Buffer.from(
          'Content-Type: text/x-odd\r\n\r\n'.padEnd(FALLBACK_SOURCE_MAX_BYTES, 'a'),
        ),
      },
      `Email 42 is over ${FALLBACK_SOURCE_MAX_BYTES} bytes and its text could not be located, so it would be sent cut`,
    ],
  ])('should neither send nor delete a draft when its source %s', async (_case, source, error) => {
    client.fetchOne
      .mockResolvedValueOnce({ ...draft, bodyStructure: undefined })
      .mockResolvedValueOnce(source);

    expect(await outcomeOf(service.sendDraft('test', 42, 'Drafts'))).toEqual({
      error,
      sent: 0,
      deleted: 0,
    });
  });

  it('should send the text of a draft that quotes a MIME part as it was written', async () => {
    const text = 'The bounce says:\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nCan you fix it?';
    fetchOneByUid(client, draft);
    client.download.mockResolvedValue(content(text));

    await service.sendDraft('test', 42, 'Drafts');

    expect(transport.sendMail.mock.calls[0]?.[0].text).toBe(text);
  });

  it('should keep a sent draft if the mailbox had no UIDVALIDITY at read time', async () => {
    Object.assign(client, { mailbox: { path: 'Drafts' } });
    fetchOneByUid(client, draft);
    client.download.mockResolvedValue(content('Hello'));

    const result = await service.sendDraft('test', 42, 'Drafts');
    expect({
      sent: transport.sendMail.mock.calls.length,
      status: result.status,
      removed: result.draftDeleted,
      deletes: client.messageDelete.mock.calls,
    }).toEqual({ sent: 1, status: 'sent', removed: false, deletes: [] });
  });

  it('should send once but leave a reused draft UID alone after a folder reset', async () => {
    fetchOneByUid(client, draft);
    client.download.mockResolvedValue(content('Hello'));
    transport.sendMail.mockImplementationOnce(async () => {
      Object.assign(client, { mailbox: { path: 'Drafts', uidValidity: 12n } });
      return { messageId: '<one@example.test>' };
    });
    const result = await service.sendDraft('test', 42, 'Drafts');
    expect([
      result.status,
      result.draftDeleted,
      transport.sendMail.mock.calls.length,
      client.messageDelete.mock.calls,
    ]).toEqual(['sent', false, 1, []]);
  });

  it('should enforce one combined download budget across inline and regular draft files', async () => {
    const clientImap = new ImapService(createImapConnections(client));
    fetchOneByUid(client, {
      ...draft,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { ...draft.bodyStructure, part: '1' },
          { ...attachmentNode('2', 'inline.png'), disposition: 'inline' },
          attachmentNode('3', 'offer.pdf'),
        ],
      },
    });
    client.download.mockImplementation(async () => content('1234'));
    await expect(clientImap.fetchDraft('test', 42, 'Drafts', 7)).rejects.toThrow(
      /Part 3.*7 byte attachment budget/,
    );
    expect(client.download.mock.calls.at(-1)?.[2]).toEqual({ uid: true, maxBytes: 4 });
  });

  it('should send a draft whose text part is empty and answered with NIL', async () => {
    fetchOneByUid(client, { ...draft, bodyStructure: { type: 'text/plain', size: 0 } });
    client.download.mockResolvedValue({});

    expect(await outcomeOf(service.sendDraft('test', 42, 'Drafts'))).toEqual({
      error: null,
      sent: 1,
      deleted: 1,
    });
  });

  it('should send a draft that is only an attachment', async () => {
    const onlyFile = {
      type: 'multipart/mixed',
      childNodes: [attachmentNode('1', 'offer.pdf')],
    };
    const source = Buffer.from(
      'Content-Type: multipart/mixed; boundary=b\r\n\r\n'.padEnd(FALLBACK_SOURCE_MAX_BYTES, 'a'),
    );
    client.fetchOne.mockImplementation(async (_range: string, query: { source?: unknown }) => {
      if (query.source) return { uid: 42, source };
      return { ...draft, bodyStructure: onlyFile };
    });
    client.download.mockResolvedValue(content('%PDF-1.7'));

    expect(await outcomeOf(service.sendDraft('test', 42, 'Drafts'))).toEqual({
      error: null,
      sent: 1,
      deleted: 1,
    });
  });

  describe('with files in the draft', () => {
    const logo = { ...attachmentNode('2', 'logo.png'), disposition: 'inline' };

    /** A draft of one text part and `file`; `answer` is what the server returns for the file. */
    function serveDraftWith(file: object, answer: () => object) {
      const text = { part: '1', type: 'text/plain', encoding: '7bit', size: 5 };
      fetchOneByUid(client, {
        ...draft,
        bodyStructure: { type: 'multipart/mixed', childNodes: [text, file] },
      });
      client.download.mockImplementation(async (_uid: string, part: string) => {
        if (part === '1') return content('Hello');
        return answer();
      });
    }

    it.each([
      ['returns nothing for', () => ({}), 'The server returned no content for part 2 of draft 42'],
      [
        'returns no bytes of',
        () => content(''),
        'The server returned no content for part 2 of draft 42',
      ],
      [
        'sends more than 50 MB of',
        () => ({ content: Readable.from([Buffer.alloc(MAX_OUTGOING_ATTACHMENT_BYTES + 1)]) }),
        'Part 2 of draft 42 exceeds the 52428800 byte attachment budget',
      ],
    ])(
      'should send nothing and keep the draft when the server %s an inline file',
      async (_case, answer, error) => {
        serveDraftWith(logo, answer);

        expect(await outcomeOf(service.sendDraft('test', 42, 'Drafts'))).toEqual({
          error,
          sent: 0,
          deleted: 0,
        });
      },
    );

    // The HTML names the image by its Content-ID, and inline keeps it out of the attachment list.
    it('should send an inline image inline, with its Content-ID', async () => {
      serveDraftWith({ ...logo, type: 'image/png', id: '<logo@example.com>' }, () =>
        content('PNG'),
      );

      await service.sendDraft('test', 42, 'Drafts');

      expect(transport.sendMail.mock.calls[0]?.[0].attachments).toEqual([
        {
          filename: 'logo.png',
          contentType: 'image/png',
          contentDisposition: 'inline',
          cid: 'logo@example.com',
          content: Buffer.from('PNG'),
        },
      ]);
    });

    it('should send an attached message as one file, without its own attachments again', async () => {
      const forwarded = {
        ...attachmentNode('2', 'original.eml'),
        type: 'message/rfc822',
        childNodes: [{ type: 'multipart/mixed', childNodes: [attachmentNode('2.2', 'scan.pdf')] }],
      };
      serveDraftWith(forwarded, () => content('Subject: Original\r\n\r\nHi'));

      await service.sendDraft('test', 42, 'Drafts');

      expect(
        transport.sendMail.mock.calls[0]?.[0].attachments.map(
          (file: { filename: string }) => file.filename,
        ),
      ).toEqual(['original.eml']);
    });
  });

  it('should not forward a message when its text could not be read', async () => {
    fetchOneByUid(client, draft);
    client.download.mockRejectedValue(new Error('Connection not available'));

    expect(
      await outcomeOf(
        service.forwardEmail('test', { emailId: '42', to: ['recipient@example.com'] }),
      ),
    ).toEqual({ error: 'Connection not available', sent: 0, deleted: 0 });
  });
});
