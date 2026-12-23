import { Readable } from 'node:stream';

import { attachmentNode } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager as createImapConnections,
  createMockImapClient,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import { createMockRateLimiter, createMockTransport } from '../test-support/smtp-harness.js';
import ImapService, { TEXT_PART_MAX_BYTES } from './imap.service.js';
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

  /** What a caller and the two servers saw of the call. */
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
      'fills the whole 64 KiB window',
      { uid: 42, source: Buffer.from('Content-Type: text/x-odd\r\n\r\n'.padEnd(65_536, 'a')) },
      'Email 42 is over 65536 bytes and its text could not be located, so it would be sent cut',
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
      'Content-Type: multipart/mixed; boundary=b\r\n\r\n'.padEnd(65_536, 'a'),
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
