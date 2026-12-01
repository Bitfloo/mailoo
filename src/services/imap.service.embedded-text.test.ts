import { Readable } from 'node:stream';

import {
  embeddedAtDepth,
  forwardedChain,
  nestedInMultipart,
} from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import type { MimeSpec } from '../test-support/imap-wire-structure.js';
import { parsedBodystructure } from '../test-support/imap-wire-structure.js';
import MAX_MIME_DEPTH from '../utils/mime-depth.js';
import ImapService, { findTextMimeParts } from './imap.service.js';

const text = (encoding = '7bit', charset = 'utf-8'): MimeSpec => ({
  type: 'text/plain',
  encoding,
  charset,
});
const html: MimeSpec = { type: 'text/html', charset: 'utf-8' };
const pdf: MimeSpec = { type: 'application/pdf', disposition: 'attachment' };
const image: MimeSpec = { type: 'image/png', disposition: 'inline' };
const mixed = (...parts: MimeSpec[]): MimeSpec => ({ type: 'multipart/mixed', parts });
const alternative = (...parts: MimeSpec[]): MimeSpec => ({ type: 'multipart/alternative', parts });
const message = (
  body: MimeSpec,
  disposition?: 'inline' | 'attachment',
  labels: { filename?: string; name?: string } = {},
): MimeSpec => ({
  type: 'message/rfc822',
  body,
  disposition,
  ...labels,
});

async function partsOf(spec: MimeSpec) {
  return findTextMimeParts(await parsedBodystructure(spec));
}

// imapflow reads a message/rfc822 part into a node holding the encapsulated message's own
// BODYSTRUCTURE, parsed here from the wire form a server sends. It numbers the parts of a multipart
// body 2.1, 2.2 as RFC 3501 does, but gives a single-part body the number of its wrapper, so
// `2` stands for the whole message, headers included: the text is what follows its header block.
describe('text of an embedded message/rfc822', () => {
  describe('findTextMimeParts', () => {
    it('should read a message with nothing else in it as its single-part text', async () => {
      expect(await partsOf(mixed(message(text('quoted-printable'))))).toEqual({
        plain: '1',
        html: undefined,
      });
    });

    it('should read the text of a forwarded message after a leading part', async () => {
      expect(await partsOf(mixed(image, message(html)))).toEqual({
        plain: undefined,
        html: '2',
      });
    });

    it('should read the alternatives of a multipart body by their own part numbers', async () => {
      expect(await partsOf(mixed(image, message(alternative(text(), html))))).toEqual({
        plain: '2.1',
        html: '2.2',
      });
    });

    it('should read a message inside a message', async () => {
      expect(await partsOf(mixed(message(mixed(image, message(html)))))).toEqual({
        plain: undefined,
        html: '1.2',
      });
    });

    it('should read a message three deep, whose text part sits in a multipart', async () => {
      const inner = message(
        mixed(image, message(mixed(image, message(alternative(text(), html))))),
      );

      expect(await partsOf(mixed(inner))).toEqual({ plain: '1.2.2.1', html: '1.2.2.2' });
    });

    // A message whose own text is in the way is read as it is; the message inside is a part of it.
    it.each<[string, MimeSpec, { plain?: string; html?: string }]>([
      ['plain first', mixed(text(), message(html)), { plain: '1' }],
      ['plain after it', mixed(message(html), text()), { plain: '2' }],
      ['html only', mixed(message(text()), html), { html: '2' }],
    ])(
      'should leave the message inside alone when the message has its own text: %s',
      async (_n, spec, expected) => {
        expect(await partsOf(spec)).toEqual({ plain: undefined, html: undefined, ...expected });
      },
    );

    // Plain from one message and html from another would show a body no sender wrote.
    it.each<[string, MimeSpec, { plain?: string; html?: string }]>([
      [
        'plain in the first, html in the second',
        mixed(message(text()), message(html)),
        { plain: '1' },
      ],
      [
        'alternatives in the second',
        mixed(message(pdf), message(alternative(text(), html)), message(text())),
        { plain: '2.1', html: '2.2' },
      ],
      ['html in the first', mixed(message(html), message(text())), { html: '1' }],
    ])(
      'should take the text of one embedded message, the first that has any: %s',
      async (_n, spec, expected) => {
        expect(await partsOf(spec)).toEqual({ plain: undefined, html: undefined, ...expected });
      },
    );

    // An attachment-disposition message/rfc822 is a file the user can save, like any other
    // attachment: get_email lists it and does not print it. One shown inline is the message body.
    it.each<[string, MimeSpec, { plain?: string }]>([
      ['single-part body', mixed(text(), message(text(), 'attachment')), { plain: '1' }],
      ['multipart body', mixed(message(alternative(text(), html), 'attachment')), {}],
      ['as the only part', mixed(message(text(), 'attachment')), {}],
      ['inside an inline message', mixed(message(mixed(image, message(text(), 'attachment')))), {}],
    ])('should not read an attachment message/rfc822: %s', async (_n, spec, expected) => {
      expect(await partsOf(spec)).toEqual({ plain: undefined, html: undefined, ...expected });
    });

    it('should read the same message/rfc822 when it is shown inline', async () => {
      expect(await partsOf(mixed(message(text(), 'inline')))).toEqual({
        plain: '1',
        html: undefined,
      });
    });

    // Fixtures emit the disposition and name parameters a server sends, parsed by imapflow.
    it('should parse inline, name-only and attachment message/rfc822 parameters as imapflow does', async () => {
      expect(
        await parsedBodystructure(mixed(message(text(), 'inline', { filename: 'fwd.eml' }))),
      ).toMatchObject({
        childNodes: [
          {
            type: 'message/rfc822',
            disposition: 'inline',
            dispositionParameters: { filename: 'fwd.eml' },
          },
        ],
      });
      expect(
        await parsedBodystructure(mixed(message(text(), undefined, { name: 'fwd.eml' }))),
      ).toMatchObject({
        childNodes: [{ type: 'message/rfc822', parameters: { name: 'fwd.eml' } }],
      });
      expect(
        await parsedBodystructure(
          mixed(message(text(), 'attachment', { filename: 'fwd.eml', name: 'fwd.eml' })),
        ),
      ).toMatchObject({
        childNodes: [
          {
            type: 'message/rfc822',
            disposition: 'attachment',
            dispositionParameters: { filename: 'fwd.eml' },
            parameters: { name: 'fwd.eml' },
          },
        ],
      });
    });

    it('should read an inline message/rfc822 that names a file', async () => {
      expect(await partsOf(mixed(message(text(), 'inline', { filename: 'fwd.eml' })))).toEqual({
        plain: '1',
        html: undefined,
      });
    });

    it('should read a message/rfc822 that has only a name parameter as the body', async () => {
      expect(await partsOf(mixed(message(text(), undefined, { name: 'fwd.eml' })))).toEqual({
        plain: '1',
        html: undefined,
      });
    });

    it('should not read an attachment message/rfc822 that names a file', async () => {
      expect(await partsOf(mixed(message(text(), 'attachment', { filename: 'fwd.eml' })))).toEqual({
        plain: undefined,
        html: undefined,
      });
    });

    it('should not read a body that is an attachment of its own', async () => {
      const attachedText: MimeSpec = { ...text(), disposition: 'attachment' };

      expect(await partsOf(mixed(message(attachedText)))).toEqual({
        plain: undefined,
        html: undefined,
      });
    });

    // imapflow numbers what sits inside a root message/rfc822 as if it were the message itself,
    // and a message/rfc822 body shares its wrapper's number, so neither has a section to name.
    it.each<[string, MimeSpec]>([
      ['a message that is itself message/rfc822', message(text())],
      [
        'a message that is itself message/rfc822 with a multipart body',
        message(alternative(text(), html)),
      ],
      ['a message/rfc822 inside a message/rfc822', mixed(message(message(text())))],
    ])('should read no text from %s', async (_n, spec) => {
      expect(await partsOf(spec)).toEqual({ plain: undefined, html: undefined });
    });

    // imapflow gives only message/rfc822 an embedded structure; the others come out as flat leaves.
    it.each(['message/global', 'message/delivery-status', 'message/partial'])(
      'should read no text from a %s part',
      async (type) => {
        expect(await partsOf(mixed({ type }))).toEqual({ plain: undefined, html: undefined });
      },
    );

    // Real BODYSTRUCTUREs, held to the hand-built nodes below that the depth rows stand on.
    it('should read the parsed tree as the hand-built one for the depth rows', async () => {
      const parsed = await parsedBodystructure(mixed(message(text())));

      expect(parsed).toMatchObject(embeddedAtDepth(1, '1', { type: 'text/plain', part: '1' }));
    });
  });

  describe('depth', () => {
    const body = { type: 'text/plain', part: '9' };

    // The wrapper is `depth` containers down and its body one more; MAX_MIME_DEPTH is the deepest
    // node the walk reads.
    it.each([
      [MAX_MIME_DEPTH - 1, { plain: '9' }],
      [MAX_MIME_DEPTH, {}],
    ])('should read a message/rfc822 %i containers deep: %j', (depth, expected) => {
      expect(findTextMimeParts(embeddedAtDepth(depth, '9', body))).toEqual({
        plain: undefined,
        html: undefined,
        ...expected,
      });
    });

    it.each([
      [MAX_MIME_DEPTH - 2, { plain: '9.1' }],
      [MAX_MIME_DEPTH - 1, {}],
    ])(
      'should read the part of a multipart message body %i containers deep: %j',
      (depth, expected) => {
        const multipart = {
          type: 'multipart/alternative',
          part: '9',
          childNodes: [{ type: 'text/plain', part: '9.1' }],
        };

        expect(findTextMimeParts(embeddedAtDepth(depth, '9', multipart))).toEqual({
          plain: undefined,
          html: undefined,
          ...expected,
        });
      },
    );

    it('should stop a chain of forwarded messages at the depth cap, without overflowing the stack', () => {
      const leaf = { type: 'text/plain', part: '1' };

      expect(findTextMimeParts(forwardedChain(100_000, leaf))).toEqual({
        plain: undefined,
        html: undefined,
      });
    });

    it('should read a chain of forwarded messages as deep as the cap allows', () => {
      // Each message adds two levels, wrapper and mixed body; the leaf then sits at 2 * levels + 1.
      const levels = Math.floor((MAX_MIME_DEPTH - 1) / 2);
      const leaf = {
        type: 'multipart/alternative',
        part: '1',
        childNodes: [{ type: 'text/plain', part: '1.1' }],
      };

      expect(findTextMimeParts(forwardedChain(levels, leaf))).toEqual({
        plain: '1.1',
        html: undefined,
      });
      expect(findTextMimeParts(forwardedChain(levels + 1, leaf))).toEqual({
        plain: undefined,
        html: undefined,
      });
    });

    it('should leave a message beside a hostile nest unread without losing the outer text', () => {
      const hostile = nestedInMultipart(100_000, { type: 'text/plain', part: '9' });

      expect(
        findTextMimeParts({
          type: 'multipart/mixed',
          childNodes: [hostile, { type: 'text/plain', part: '2' }],
        }),
      ).toEqual({ plain: '2', html: undefined });
    });
  });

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

    // An attachment message is listed, as every attachment is, and its body is left in it.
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
