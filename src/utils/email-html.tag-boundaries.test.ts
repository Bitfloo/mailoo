import seededRandom from '../test-support/seeded-random.js';
import { applyBodyFormat, applyBodyFormatWithDefaultCap } from './email-body.js';

/*
 * format="full" is safe only while the sanitizer and a browser end every tag at the same `>`.
 * The payloads behind a quote in a closing tag, a bare `<` and an <xmp> ran in Chromium when the
 * sanitizer counted every quote in a tag as opening a value.
 */

const IMG = '<img src=x onerror=alert(1)>';

const full = (html: string, maxLength?: number) =>
  applyBodyFormat(undefined, html, 'full', maxLength);

describe('applyBodyFormat full format, where a tag ends', () => {
  it.each([
    ['a stray quote in a closing tag', `<p>Hi</p ">${IMG}">`, '<p>Hi</p>">'],
    ['an attribute in a closing tag', '<p>Hi</p onclick=alert(1)>', '<p>Hi</p>'],
    [
      'a second quote after a value',
      `<p x="a""><script>alert(1)</script>" >tail`,
      '<p x="a">" >tail',
    ],
    ['a quote inside an unquoted value', `<p x=a"b>${IMG}">`, '<p x=a"b>">'],
    ['a quote in place of a name', `<p ">${IMG}">`, '<p>">'],
    [
      'a name that starts with an equals sign, behind a dropped attribute',
      `<p x onclick=1 ="y>one<a title=">${IMG}">two`,
      `<p x>one<a title="&gt;&lt;img src=x onerror=alert(1)&gt;">two`,
    ],
    ['a slash between a name and an equals sign', '<p x/=" onmouseover=alert(1)>">t', '<p x>">t'],
    ['a < in place of a name', '<p <b>t', '<p>t'],
    [
      'white space between an equals sign and a quoted value',
      '<a href= "https://example.com/?a>b">l</a>',
      '<a href= "https://example.com/?a&gt;b">l</a>',
    ],
    ['a comment between a bare < and a tag name', `<<!---->${IMG.slice(1)}`, `&lt;${IMG.slice(1)}`],
    [
      'a dropped tag between a bare < and a tag name',
      `<<o:p>${IMG.slice(1)}`,
      `&lt;${IMG.slice(1)}`,
    ],
    [
      'a comment that is only <!-->',
      `<!--><p title="-->${IMG}">x</p>`,
      '<p title="--&gt;&lt;img src=x onerror=alert(1)&gt;">x</p>',
    ],
  ])('should end the tag where a browser does for %s', (_case, html, expected) => {
    expect(full(html)).toBe(expected);
  });

  // A browser reads the inside of these as text up to the end tag, wherever that is written.
  it.each(['xmp', 'noembed', 'noframes', 'plaintext'])(
    'should drop a %s tag, whose content a browser does not read as markup',
    (name) => {
      expect(full(`<${name}><p title="</${name}>${IMG}">x</p>`)).toBe(
        `<p title="&lt;/${name}&gt;&lt;img src=x onerror=alert(1)&gt;">x</p>`,
      );
    },
  );

  // get_emails and get_thread print one body after another, so the next sender writes what follows.
  it.each([10, 20, 27])('should not leave a tag open when maxLength %i cuts it', (limit) => {
    expect(full('<p>Hi</p><a title="one two">x</a>', limit)).toMatch(/^<p>Hi<\/p>\n\n… \(\d+ more/);
  });

  it('should not leave a tag open when the default cap cuts it', () => {
    const whole = `<p>${'x'.repeat(19_980)}</p>`;
    const body = applyBodyFormatWithDefaultCap(
      undefined,
      `${whole}<a title="${'y'.repeat(100)}">z</a>`,
      'full',
    );
    expect(body.startsWith(`${whole}\n\n[Truncated at 20000 characters`)).toBe(true);
  });

  it('should cut a body without tags at exactly maxLength', () => {
    expect(full('plain words only', 5)).toMatch(/^plain\n\n… \(11 more/);
  });

  it('should drop an embed tag that names no source', () => {
    expect(full('<embed type="application/pdf">Hello')).toBe('Hello');
  });
});

// The only shape of tag the sanitizer may write: every value ends where it opened, and no `<` or
// `>` is left inside. On this subset there is one way to read a tag, so no browser is needed.
const ATTRIBUTE =
  /[ \t\n\f\r]+([^\s"'<>/=]+)(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>][^\s<>]*)?)?/;
const TAG = new RegExp(`</[a-z][a-z0-9]*>|<([a-z][a-z0-9]*)((?:${ATTRIBUTE.source})*)>`, 'g');
const ACTIVE_TAG =
  /^(?:script|style|xmp|img|svg|textarea|noembed|iframe|object|embed|link|meta|base|form|video)$/;
const ACTIVE_ATTRIBUTE = /^(?:on[a-z]+|src|style)$/i;

/** What makes this HTML unsafe to render: markup outside the subset, or an active name in it. */
function unsafeParts(html: string): string[] {
  const tags = [...html.matchAll(TAG)];
  const names = tags.flatMap(([, , attributes]) =>
    [...(attributes ?? '').matchAll(new RegExp(ATTRIBUTE, 'g'))].map(([, name]) => name ?? ''),
  );
  return [
    ...(html.replaceAll(TAG, '').includes('<') ? ['a tag outside the subset'] : []),
    ...tags.map(([, tag]) => tag ?? '').filter((tag) => ACTIVE_TAG.test(tag)),
    ...names.filter((name) => ACTIVE_ATTRIBUTE.test(name)),
  ];
}

describe('applyBodyFormat full format, random tag soup', () => {
  const PIECES = [
    ...['<', '</', '<!--', '-->', '--!>', '<!', '<?', '>', '/', '=', '"', "'", ' ', '\n', '\0'],
    ...['p', 'a', 'td', 'o:p', 'xmp', 'script', 'style', 'img', 'svg', 'textarea', 'noembed'],
    ...['iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'video'],
    ...[' title="', " alt='", ' x=', ' onerror=alert(1)', ' onclick="', ' src=x', ' style="'],
    ...['<p ', '<a ', '</p ', '<script>', '</script>', '<xmp>', '</xmp>', '&quot;', 'word', IMG],
  ];

  function soup(random: () => number): string {
    const length = 1 + Math.floor(random() * 25);
    return Array.from({ length }, () => PIECES[Math.floor(random() * PIECES.length)] ?? '').join(
      '',
    );
  }

  it('should write only closed tags without active content for 5000 seeded inputs', () => {
    const random = seededRandom(20_261_223);
    const unsafe = Array.from({ length: 5_000 }, () => soup(random))
      .map((html) => {
        const limit = 1 + Math.floor(random() * 60);
        return {
          html,
          limit,
          unsafe: [...unsafeParts(full(html)), ...unsafeParts(full(html, limit))],
        };
      })
      .filter(({ unsafe: parts }) => parts.length > 0);

    expect(unsafe).toEqual([]);
  });
});
