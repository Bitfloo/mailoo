import {
  embeddedAtDepth,
  forwardedChain,
  nestedInMultipart,
} from '../test-support/imap-bodystructure.js';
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
import MAX_MIME_DEPTH from '../utils/mime-depth.js';
import { findTextMimeParts } from './imap.service.js';

const pdf: MimeSpec = { type: 'application/pdf', disposition: 'attachment' };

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
});
