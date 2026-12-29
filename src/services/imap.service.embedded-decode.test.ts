import { Readable } from 'node:stream';

import {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import type { MimeSpec } from '../test-support/imap-wire-structure.js';
import {
  alternative,
  html,
  image,
  message,
  mixed,
  parsedBodystructure,
  text,
} from '../test-support/imap-wire-structure.js';
import ImapService from './imap.service.js';

describe('text of an embedded message/rfc822', () => {
  describe('get_email', () => {
    let client: ReturnType<typeof createMockImapClient>;
    let service: ImapService;

    beforeEach(() => {
      client = createMockImapClient();
      service = new ImapService(createMockConnectionManager(client));
    });

    async function fetched(spec: MimeSpec) {
      fetchOneByUid(client, {
        uid: 10,
        envelope: { subject: 'Fwd', from: [{ address: 'a@example.com' }] },
        flags: new Set<string>(),
        bodyStructure: await parsedBodystructure(spec),
      });
    }

    function serveParts(byPart: Record<string, Buffer>) {
      client.download.mockImplementation(async (_uid: string, part: string) => ({
        content: Readable.from(byPart[part.toLowerCase()] ? [byPart[part.toLowerCase()]] : []),
      }));
    }

    const HEADERS =
      'From: original@example.com\r\nSubject: Original\r\nContent-Type: text/plain\r\n';

    // The section is the encapsulated message as it was sent: headers, a blank line, the body in the
    // transfer encoding it states, which nothing has decoded.
    it.each<[string, string, string, Buffer, string]>([
      [
        'quoted-printable',
        'utf-8',
        'plain',
        Buffer.from('za=C5=BC=C3=B3=C5=82=C4=87 =\r\ngo'),
        'zażółć go',
      ],
      ['base64', 'utf-8', 'plain', Buffer.from(Buffer.from('zażółć').toString('base64')), 'zażółć'],
      ['quoted-printable', 'iso-8859-2', 'plain', Buffer.from('za=BF=F3=B3=E6'), 'zażółć'],
      ['8bit', 'utf-8', 'html', Buffer.from('<p>zażółć</p>'), '<p>zażółć</p>'],
    ])(
      'should decode the %s %s text of a message inside a message',
      async (encoding, charset, kind, octets, expected) => {
        const body: MimeSpec =
          kind === 'html' ? { type: 'text/html', encoding, charset } : text(encoding, charset);
        await fetched(mixed(image, message(body)));
        serveParts({ 2: Buffer.concat([Buffer.from(`${HEADERS}\r\n`), octets]) });

        const email = await service.getEmail('test', '10');

        expect(kind === 'html' ? email.bodyHtml : email.bodyText).toBe(expected);
        expect(client.download.mock.calls.map((call) => call[1])).toEqual(['2']);
      },
    );

    // Where the body starts, for the header blocks mail comes with.
    it.each<[string, string, string | undefined]>([
      ['CRLF line ends', `${HEADERS}\r\nfirst\r\n\r\nsecond`, 'first\r\n\r\nsecond'],
      [
        'an LF blank line before a CRLF one',
        'Subject: x\n\nfirst\r\n\r\nsecond',
        'first\r\n\r\nsecond',
      ],
      [
        'a CRLF blank line before an LF one',
        'Subject: x\r\n\r\nfirst\n\nsecond',
        'first\n\nsecond',
      ],
      [
        'LF line ends',
        'Subject: x\nContent-Type: text/plain\n\nfirst\n\nsecond',
        'first\n\nsecond',
      ],
      ['a folded header', 'Subject: a\r\n b\r\n\r\nbody', 'body'],
      ['no header, CRLF', '\r\nbody', 'body'],
      ['no header, LF', '\nbody', 'body'],
      ['an empty body', `${HEADERS}\r\n`, ''],
      ['no blank line at all', HEADERS.trimEnd(), undefined],
    ])(
      'should read the body of a message inside a message with %s',
      async (_n, section, expected) => {
        await fetched(mixed(image, message(text())));
        serveParts({ 2: Buffer.from(section) });

        const email = await service.getEmail('test', '10');

        expect(email.bodyText).toBe(expected);
      },
    );

    it('should download the alternatives of a multipart message body by part number', async () => {
      await fetched(mixed(image, message(alternative(text(), html))));
      downloadReturnsPartName(client);

      const email = await service.getEmail('test', '10');

      expect([email.bodyText, email.bodyHtml]).toEqual(['body-of-part-2.1', 'body-of-part-2.2']);
    });

    it('should show the text of the message, not the forwarded one, when it has its own', async () => {
      await fetched(mixed(text(), message(text())));
      downloadReturnsPartName(client);

      const email = await service.getEmail('test', '10');

      expect(email.bodyText).toBe('body-of-part-1');
      expect(client.download).toHaveBeenCalledTimes(1);
    });

    it('should list an attachment message/rfc822 and not read its body', async () => {
      await fetched(mixed(text(), message(text(), 'attachment')));
      downloadReturnsPartName(client);

      const email = await service.getEmail('test', '10');

      expect([
        email.bodyText,
        email.hasAttachments,
        email.attachments.map((a) => [a.filename, a.mimeType]),
        client.download.mock.calls.map((call) => call[1]),
      ]).toEqual(['body-of-part-1', true, [['unnamed', 'message/rfc822']], ['1']]);
    });

    it('should not download a body that is only an attachment message/rfc822', async () => {
      await fetched(mixed(message(alternative(text(), html), 'attachment')));
      downloadReturnsPartName(client);

      const email = await service.getEmail('test', '10');

      expect([email.hasAttachments, client.download.mock.calls.length]).toEqual([true, 0]);
    });

    // The source fallback fills a single-part outer only; a multipart that holds an unread
    // message/rfc822 keeps an empty body even when the raw source is already in the FETCH.
    it('should not fill the body from the source of a multipart that holds only an attachment message', async () => {
      const source = [
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: message/rfc822; name=fwd.eml',
        'Content-Disposition: attachment; filename=fwd.eml',
        '',
        'From: original@example.com',
        '',
        'Forwarded secret',
        '--b1--',
        '',
      ].join('\r\n');
      fetchOneByUid(client, {
        uid: 10,
        envelope: { subject: 'Fwd', from: [{ address: 'a@example.com' }] },
        flags: new Set<string>(),
        source: Buffer.from(source),
        bodyStructure: await parsedBodystructure(
          mixed(message(text(), 'attachment', { filename: 'fwd.eml' })),
        ),
      });

      const email = await service.getEmail('test', '10');

      expect([
        email.bodyText,
        email.bodyHtml,
        email.hasAttachments,
        email.attachments.map((a) => [a.filename, a.mimeType]),
      ]).toEqual([undefined, undefined, true, [['fwd.eml', 'message/rfc822']]]);
    });

    // No section names the text of a root message/rfc822, so nothing is asked of the server for it.
    it.each<[string, MimeSpec]>([
      ['single-part body', message(text())],
      ['multipart body', message(alternative(text(), html))],
      ['message/rfc822 body', mixed(message(message(text())))],
    ])('should download nothing for a root message/rfc822 with a %s', async (_n, spec) => {
      await fetched(spec);
      downloadReturnsPartName(client);

      await service.getEmail('test', '10');

      expect(client.download).not.toHaveBeenCalled();
    });

    it('should list no attachment for an inline message/rfc822', async () => {
      await fetched(mixed(message(text())));
      serveParts({ 1: Buffer.from('Subject: Original\r\n\r\nforwarded') });

      const email = await service.getEmail('test', '10');

      expect([email.bodyText, email.hasAttachments, email.attachments]).toEqual([
        'forwarded',
        false,
        [],
      ]);
    });
  });
});
