import type { BodyFormat } from './email-body.js';
import {
  applyBodyFormat,
  applyBodyFormatWithDefaultCap,
  DEFAULT_BODY_MAX_LENGTH,
  decodePartPrefix,
  HTML_TRUNCATED_NOTE,
  looksLikeRawMime,
  MAX_HTML_INPUT_CHARS,
  preferRicherPlain,
  stripHtml,
} from './email-body.js';

const mimeBoundaryDump =
  '--_000_BE0\r\nContent-Type: text/plain; charset="utf-8"\r\n\r\nSGkgSmFrb2I=';

describe('looksLikeRawMime', () => {
  it('detects multipart boundary dumps', () => {
    expect(looksLikeRawMime('--_000_ABC\r\nContent-Type: text/plain')).toBe(true);
  });

  it('detects boundary dumps used in full-format fixtures', () => {
    expect(looksLikeRawMime(mimeBoundaryDump)).toBe(true);
  });

  it('does not flag ordinary prose', () => {
    expect(looksLikeRawMime('Hello, please see the attached invoice.')).toBe(false);
  });

  it('does not treat -----Original Message----- as a MIME dump', () => {
    const quoted = 'Thanks for this.\n\n-----Original Message-----\nFrom: Bob\nHello';
    expect(looksLikeRawMime(quoted)).toBe(false);
  });
});

describe('preferRicherPlain', () => {
  it('keeps a reasonable plain-text body', () => {
    const plain = 'Meeting moved to Thursday at 3pm.';
    const html = '<p>Meeting moved to Thursday at 3pm.</p>';
    expect(preferRicherPlain(plain, html)).toBe(plain);
  });

  it('uses HTML-derived text when the plain part is a tiny fallback', () => {
    const plain = 'View this email in your browser.';
    const html =
      '<html><body><p>Full message content including important details and an expiry date of 2026-04-01.</p></body></html>';
    expect(preferRicherPlain(plain, html)).toContain('expiry date of 2026-04-01');
  });

  it('does not keep the stub plain when HTML carries the message', () => {
    const plain = 'View this email in your browser.';
    const html =
      '<html><body><p>Full message content including important details and an expiry date of 2026-04-01.</p></body></html>';
    expect(preferRicherPlain(plain, html)).not.toBe(plain);
  });
});

describe('stripHtml', () => {
  it('removes tags and keeps text content', () => {
    expect(stripHtml('<p>Hello</p>')).toBe('Hello');
  });

  it('decodes a named entity in text', () => {
    expect(stripHtml('<p>a &amp; b</p>')).toBe('a & b');
  });

  it('drops script content when the closing tag is missing', () => {
    expect(stripHtml('<p>Hello</p><script>alert(1)')).toBe('Hello');
  });

  it('does not leave an encoded script tag in the text', () => {
    const text = stripHtml('&lt;script&gt;alert(1)&lt;/script&gt;<p>Hello</p>');
    expect(text).not.toMatch(/<script/i);
    expect(text).not.toContain('alert(1)');
    expect(text).toContain('Hello');
  });

  it('removes a script tag hidden under three entity layers', () => {
    expect(stripHtml('&amp;amp;lt;script&amp;amp;gt;z&amp;amp;lt;/script&amp;amp;gt;')).toBe('');
  });

  it('leaves a fourth entity layer as text', () => {
    // MAX_DECODE_PASSES bounds the work on a deep entity chain; this residue is intended.
    expect(
      stripHtml('&amp;amp;amp;lt;script&amp;amp;amp;gt;w&amp;amp;amp;lt;/script&amp;amp;amp;gt;'),
    ).toBe('&lt;script&gt;w&lt;/script&gt;');
  });

  it('drops a style block and its remote URL', () => {
    expect(stripHtml('<style>@import url(https://evil.example/a.css);</style>Hi')).toBe('Hi');
    expect(stripHtml('<style>@import url(https://evil.example/a.css)')).not.toContain(
      'evil.example',
    );
  });

  // Each of these once took the text behind it along, up to the next quote or the end of the mail.
  it.each([
    [
      'a doubled quote',
      '<p style="color:red"">Due: 500</p><p class="x">Ref 12</p>',
      'Due: 500\n\nRef 12',
    ],
    ['an apostrophe in an unquoted value', `<a title=Bob's href="x">link</a> after`, 'link after'],
    ['one encoded quote in a value', '<img alt="15.6&quot; laptop"><p>In stock</p>', 'In stock'],
    ['a < in front of a digit', '<p>I <3 it</p>', 'I <3 it'],
    ['an empty closing tag', 'one</>two', 'onetwo'],
    ['a comment that is only <!-->', '<!-->Hello', 'Hello'],
    ['a comment that ends in --!>', '<!-- x --!>Hello', 'Hello'],
    ['an embed tag, which has no end tag', '<embed src="x">Hello', 'Hello'],
  ])('should keep the text after %s', (_case, html, expected) => {
    expect(stripHtml(html)).toBe(expected);
  });

  it('should end a tag by its quotes as written, before any reference is decoded', () => {
    expect(stripHtml('<a title="&quot;a&quot; > b">link</a>')).toBe('link');
  });

  it('drops an unclosed tag that points at a remote resource', () => {
    expect(stripHtml('<p>Hi</p><img src="https://evil.example/pixel.gif"')).toBe('Hi');
  });

  it('drops script in a body larger than a megabyte and keeps all of the text', () => {
    const letters = 'A'.repeat(2_000_000);
    const text = stripHtml(`<script>alert(1)</script><p>${letters}</p>`);
    expect(text).not.toContain('alert(1)');
    expect(text).toBe(letters);
  });

  it('should lowercase the HTML once per walk however many style blocks it drops', () => {
    // A newsletter with one <style> per table cell once lowercased the whole body per tag;
    // the walk runs on the single event loop, so every MCP session and the watcher stall with it.
    const replace = vi.spyOn(String.prototype, 'replace');
    try {
      stripHtml(`${'<style>a{}</style>'.repeat(1_000)}<p>Hello</p>`);
      const lowercasings = replace.mock.calls.filter(
        ([pattern]) => pattern instanceof RegExp && pattern.source === '[A-Z]+',
      );
      expect(lowercasings).toHaveLength(1);
    } finally {
      replace.mockRestore();
    }
  });

  it('should keep text after a script when a character before it lengthens on lowercasing', () => {
    // 'İ'.toLowerCase() is two code units, so a lowercased copy no longer lines up with the source.
    expect(stripHtml('<p>İ</p><script>x</script>Hi')).toBe('İ\n\nHi');
  });

  it('should convert an HTML part of exactly MAX_HTML_INPUT_CHARS without a cut note', () => {
    const html = `<p>${'A'.repeat(MAX_HTML_INPUT_CHARS - '<p></p>'.length)}</p>`;
    expect(stripHtml(html).length).toBe(MAX_HTML_INPUT_CHARS - '<p></p>'.length);
  });

  it('should convert at most MAX_HTML_INPUT_CHARS of HTML and say the rest was cut', () => {
    const text = stripHtml(`<p>${'A'.repeat(MAX_HTML_INPUT_CHARS + 1_000)}</p>`);
    expect({ length: text.length, tail: text.slice(-HTML_TRUNCATED_NOTE.length) }).toEqual({
      length: MAX_HTML_INPUT_CHARS - '<p>'.length + HTML_TRUNCATED_NOTE.length,
      tail: HTML_TRUNCATED_NOTE,
    });
  });
});

describe('applyBodyFormat', () => {
  it('for text format, exposes HTML content hidden by a stub plain part', () => {
    const body = applyBodyFormat(
      'View this email in your browser.',
      '<p>Offer expires 2026-04-01. Terms apply.</p><p>More details in the full campaign.</p>',
      'text',
    );
    expect(body).toContain('Offer expires 2026-04-01');
  });

  it('for full format, drops script, style, and remote resources', () => {
    const html =
      '<p>Hello</p><script>alert(1)</script><style>@import "https://evil.example/a.css";</style><img src="https://evil.example/p.png">';
    expect(applyBodyFormat(undefined, html, 'full')).toBe('<p>Hello</p>');
  });

  it('for full format, skips raw MIME dumps in favour of HTML', () => {
    const html = '<p>Hi Jakob, please activate the account.</p>';
    expect(applyBodyFormat(mimeBoundaryDump, html, 'full')).toBe(html);
  });

  // A client that renders format="full" as HTML must not load or run markup typed into a plain part.
  it('for full format, escapes markup in the text/plain part it returns', () => {
    const plain = '<script>alert(1)</script><img src="https://evil.example/p.png">';
    expect(applyBodyFormat(plain, '<p>Safe</p>', 'full')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src="https://evil.example/p.png"&gt;',
    );
  });

  it('for full format, escapes an ampersand so encoded markup in the plain part stays text', () => {
    expect(applyBodyFormat('&lt;img src=x&gt; Tom & Jerry', undefined, 'full')).toBe(
      '&amp;lt;img src=x&amp;gt; Tom &amp; Jerry',
    );
  });

  it.each(['text', 'stripped'] as const)(
    'for %s format, returns markup in the plain part as written',
    (format) => {
      const plain = 'Ada <ada@example.com> wrote: a < b & c';
      expect(applyBodyFormat(plain, undefined, format)).toBe(plain);
    },
  );

  // The cap counts the characters a client receives, so it applies to the escaped text.
  it('for full format, caps the escaped plain part, not the part as written', () => {
    const plain = '<'.repeat(150);
    expect(applyBodyFormat(plain, undefined, 'full', 100)).toBe(
      `${'&lt;'.repeat(25)}\n\n… (500 more characters — increase maxLength to read the full body)`,
    );
  });

  it('for full format, applies the default cap to the escaped plain part', () => {
    const plain = '<'.repeat(DEFAULT_BODY_MAX_LENGTH);
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'full')).toBe(
      `${'&lt;'.repeat(DEFAULT_BODY_MAX_LENGTH / 4)}\n\n[Truncated at ${DEFAULT_BODY_MAX_LENGTH} characters — pass a larger maxLength for the complete body]`,
    );
  });

  it('for full format, cuts an ampersand-dense plain part before an entity, not inside one', () => {
    expect(applyBodyFormat('&'.repeat(30), undefined, 'full', 12)).toBe(
      '&amp;&amp;\n\n… (140 more characters — increase maxLength to read the full body)',
    );
  });

  it('for full format, keeps nothing when the cap is shorter than an opening entity', () => {
    expect(applyBodyFormat('> quoted', undefined, 'full', 3)).toBe(
      '\n\n… (11 more characters — increase maxLength to read the full body)',
    );
  });

  it('for full format, cuts the default cap before an entity, not inside one', () => {
    const plain = `a${'&'.repeat(DEFAULT_BODY_MAX_LENGTH / 5)}`;
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'full')).toBe(
      `a${'&amp;'.repeat(DEFAULT_BODY_MAX_LENGTH / 5 - 1)}\n\n[Truncated at ${DEFAULT_BODY_MAX_LENGTH} characters — pass a larger maxLength for the complete body]`,
    );
  });

  // Only an escaped plain part is cut back before an entity; any other body is cut at the cap.
  const BARE_AMPERSAND_BODIES: [string, BodyFormat, string | undefined, string | undefined][] = [
    ['text format', 'text', 'Tom & Jerry '.repeat(20), undefined],
    ['stripped format', 'stripped', 'Tom & Jerry '.repeat(20), undefined],
    ['full format from the HTML part', 'full', undefined, `<p>${'Tom & Jerry '.repeat(20)}</p>`],
  ];
  it.each(BARE_AMPERSAND_BODIES)(
    'for %s, cuts a body with a bare ampersand at exactly maxLength',
    (_case, format, text, html) => {
      const whole = applyBodyFormat(text, html, format);
      expect(applyBodyFormat(text, html, format, 100)).toBe(
        `${whole.slice(0, 100)}\n\n… (${whole.length - 100} more characters — increase maxLength to read the full body)`,
      );
    },
  );

  it('leaves a body exactly DEFAULT_BODY_MAX_LENGTH long without a truncation note', () => {
    const plain = 'x'.repeat(DEFAULT_BODY_MAX_LENGTH);
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'text')).toBe(plain);
  });

  it('for text format, cuts a body with a bare ampersand at exactly the default cap', () => {
    const plain = `Tom & Jerry ${'x'.repeat(DEFAULT_BODY_MAX_LENGTH)}`;
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'text')).toBe(
      `${plain.slice(0, DEFAULT_BODY_MAX_LENGTH)}\n\n[Truncated at ${DEFAULT_BODY_MAX_LENGTH} characters — pass a larger maxLength for the complete body]`,
    );
  });

  // Every cap that cuts a part mixing all three escaped characters.
  const MIXED_PLAIN = 'a&<b>c&&>';
  const MIXED_ESCAPED = 'a&amp;&lt;b&gt;c&amp;&amp;&gt;';
  it.each(Array.from({ length: MIXED_ESCAPED.length - 1 }, (_, i) => i + 1))(
    'for full format, a cap of %i keeps the longest run of whole escaped characters',
    (cap) => {
      const units = MIXED_ESCAPED.match(/&[a-z]+;|[^&]/g) ?? [];
      let head = '';
      for (const unit of units) {
        if (head.length + unit.length > cap) break;
        head += unit;
      }
      expect(applyBodyFormat(MIXED_PLAIN, undefined, 'full', cap)).toBe(
        `${head}\n\n… (${MIXED_ESCAPED.length - head.length} more characters — increase maxLength to read the full body)`,
      );
    },
  );

  it('for full format, keeps every character of a plain address line', () => {
    expect(applyBodyFormat('Ada <ada@example.com> wrote:\n> a < b', undefined, 'full')).toBe(
      'Ada &lt;ada@example.com&gt; wrote:\n&gt; a &lt; b',
    );
  });

  it('for full format, keeps a text/plain body that quotes Original Message', () => {
    const body = 'See below.\n\n-----Original Message-----\nFrom: Alice\nCan we meet?';
    expect(applyBodyFormat(body, undefined, 'full')).toBe(body);
  });

  it('for text format, keeps Original Message separator in the body', () => {
    const body = 'See below.\n\n-----Original Message-----\nFrom: Alice\nCan we meet?';
    expect(applyBodyFormat(body, undefined, 'text')).toContain('-----Original Message-----');
  });

  it('for stripped format, drops quoted lines and signature separators', () => {
    const body = 'New reply here.\n\n> quoted earlier text\n\n-- \nSent from my phone';
    expect(applyBodyFormat(body, undefined, 'stripped')).toBe('New reply here.');
  });

  it('for text format, strips tags when only HTML is present', () => {
    expect(applyBodyFormat(undefined, '<p>Hello <strong>world</strong></p>', 'text')).toContain(
      'Hello world',
    );
  });

  it('for text format, keeps paragraph text when HTML starts with a data-URI image larger than a megabyte', () => {
    const html = `<img src="data:image/png;base64,${'A'.repeat(1_100_000)}"><p>Meet at noon.</p>`;
    expect(applyBodyFormat(undefined, html, 'text')).toBe('Meet at noon.');
  });

  it('for full format, keeps the paragraph when HTML starts with a data-URI image larger than a megabyte', () => {
    const html = `<img src="data:image/png;base64,${'A'.repeat(1_100_000)}"><p>Meet at noon.</p>`;
    expect(applyBodyFormat(undefined, html, 'full')).toBe('<p>Meet at noon.</p>');
  });

  it('for full format, should sanitize at most MAX_HTML_INPUT_CHARS of HTML and say the rest was cut', () => {
    const body = applyBodyFormat(
      undefined,
      `<p>${'A'.repeat(MAX_HTML_INPUT_CHARS + 1_000)}</p>`,
      'full',
    );
    expect({ length: body.length, tail: body.slice(-HTML_TRUNCATED_NOTE.length) }).toEqual({
      length: MAX_HTML_INPUT_CHARS + HTML_TRUNCATED_NOTE.length,
      tail: HTML_TRUNCATED_NOTE,
    });
  });

  it('truncates the body and reports remaining characters when maxLength is exceeded', () => {
    const bodyText =
      'Offer expires 2026-04-01. Terms apply. More details in the full campaign follow-up including eligibility, refund windows, and the activation steps for each recipient.';
    const maxLength = 100;
    const remaining = bodyText.length - maxLength;
    expect(applyBodyFormat(bodyText, undefined, 'full', maxLength)).toBe(
      `${bodyText.slice(0, maxLength)}\n\n… (${remaining} more characters — increase maxLength to read the full body)`,
    );
  });

  it('leaves the body intact when its length equals maxLength', () => {
    const maxLength = 100;
    const source =
      'Offer expires 2026-04-01. Terms apply. More details in the full campaign follow-up including eligibility, refund windows, and the activation steps for each recipient.';
    const bodyText = source.slice(0, maxLength);
    expect(applyBodyFormat(bodyText, undefined, 'full', maxLength)).toBe(bodyText);
  });

  it('leaves the body intact when maxLength is not positive', () => {
    const bodyText =
      'Offer expires 2026-04-01. Terms apply. More details in the full campaign follow-up including eligibility, refund windows, and the activation steps for each recipient.';
    expect(applyBodyFormat(bodyText, undefined, 'full', 0)).toBe(bodyText);
  });

  it('caps at 20,000 characters by default in applyBodyFormatWithDefaultCap when maxLength is omitted', () => {
    const huge = 'X'.repeat(DEFAULT_BODY_MAX_LENGTH + 500);
    const out = applyBodyFormatWithDefaultCap(huge, undefined, 'text');
    expect(out).toBe(
      `${'X'.repeat(DEFAULT_BODY_MAX_LENGTH)}\n\n[Truncated at 20000 characters — pass a larger maxLength for the complete body]`,
    );
  });

  // The notice once offered format="full" as a way out, and a client that took it got the same cut.
  it('caps format="full" the same way when maxLength is omitted', () => {
    const huge = 'X'.repeat(DEFAULT_BODY_MAX_LENGTH + 500);
    expect(applyBodyFormatWithDefaultCap(huge, undefined, 'full')).toBe(
      applyBodyFormatWithDefaultCap(huge, undefined, 'text'),
    );
  });
});

describe('decodePartPrefix', () => {
  const POLISH = 'Zażółć gęślą jaźń';

  it('should decode base64 wrapped in CRLF lines', () => {
    // 36 characters on 10-character lines: 3 CRLFs make 42 octets, not a multiple of 4.
    const wrapped =
      Buffer.from(POLISH)
        .toString('base64')
        .match(/.{1,10}/g)
        ?.join('\r\n') ?? '';

    expect(decodePartPrefix(Buffer.from(wrapped), 'base64', 'utf-8')).toBe(POLISH);
  });

  it('should decode the whole groups of base64 cut mid-group', () => {
    // 10 characters: two whole groups carry "Zażó", the last two are cut off.
    const cut = Buffer.from(POLISH).toString('base64').slice(0, 10);

    expect(decodePartPrefix(Buffer.from(cut), 'base64', 'utf-8')).toBe('Zażó');
  });

  it('should join a quoted-printable soft line break', () => {
    expect(decodePartPrefix(Buffer.from('Za=C5=BC=\r\n=C3=B3'), 'quoted-printable', 'utf-8')).toBe(
      'Zażó',
    );
  });

  // RFC 2045 asks for uppercase hex, but some encoders write lowercase.
  it('should decode a quoted-printable escape written in lowercase hex', () => {
    expect(decodePartPrefix(Buffer.from('Za=c5=bc'), 'quoted-printable', 'utf-8')).toBe('Zaż');
  });

  it.each([
    ['a bare =', 'Za=C5=BC='],
    ['= and one hex digit', 'Za=C5=BC=C'],
    ['the CR of a soft break', 'Za=C5=BC=\r'],
  ])('should drop a quoted-printable escape the cut left as %s', (_cut, qp) => {
    expect(decodePartPrefix(Buffer.from(qp), 'quoted-printable', 'utf-8')).toBe('Zaż');
  });

  it('should hold back a UTF-8 character the cut split', () => {
    const cut = Buffer.from('Zaż').subarray(0, 3);

    expect(decodePartPrefix(cut, undefined, 'utf-8')).toBe('Za');
  });

  it('should decode the declared charset', () => {
    const iso88592 = Buffer.from([0x5a, 0x61, 0xbf, 0xf3, 0xb3, 0xe6]);

    expect(decodePartPrefix(iso88592, '7bit', 'iso-8859-2')).toBe('Zażółć');
  });

  it('should fall back to UTF-8 for a charset label it does not know', () => {
    expect(decodePartPrefix(Buffer.from('Zażółć'), '8bit', 'x-unknown-charset')).toBe('Zażółć');
  });
});
