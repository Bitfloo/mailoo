import { describe, expect, it } from 'vitest';
import { applyBodyFormat } from './email-body.js';
import { MAX_DECODE_PASSES } from './email-html.js';

/*
 * Every way HTML lets a character reference spell a URL scheme, generated from the
 * character-reference rules a browser applies once to an attribute value. Each spelling is
 * crossed with every safe URL, which has to keep its href, and every unsafe URL, which has to
 * lose it.
 */

type Spell = (char: string) => string;

const hex = (char: string) => (char.codePointAt(0) ?? 0).toString(16);
const dec = (char: string) => String(char.codePointAt(0) ?? 0);
const NAMED: Record<string, string> = { ':': '&colon;', '\t': '&Tab;', '\n': '&NewLine;' };

/** One-pass spellings: a browser decodes each back to the character it spells. */
const ONE_PASS: [string, Spell][] = [
  ['as written', (char) => char],
  ['decimal references', (char) => `&#${dec(char)};`],
  ['decimal references without a semicolon', (char) => `&#${dec(char)}`],
  ['decimal references with leading zeros', (char) => `&#${'0'.repeat(20)}${dec(char)};`],
  ['lower-case hex references', (char) => `&#x${hex(char)};`],
  ['upper-case hex references', (char) => `&#X${hex(char).toUpperCase()};`],
  ['hex references without a semicolon', (char) => `&#x${hex(char)}`],
  ['hex references with leading zeros', (char) => `&#x${'0'.repeat(20)}${hex(char)};`],
  ['named references where HTML has one, else the character', (char) => NAMED[char] ?? char],
];

// The rest of each URL starts with a character that cannot extend a reference without a
// semicolon, and each URL is also tried with nothing after its scheme.
const SAFE_URLS: [string, string][] = [
  ['https:', '//example.com/'],
  ['http:', '//example.com/'],
  ['mailto:', 'user@example.com'],
  ['HtTpS:', '//example.com/'],
];
const UNSAFE_URLS: [string, string][] = [
  // eslint-disable-next-line no-script-url -- input that has to lose its href
  ['javascript:', 'void(0)'],
  // eslint-disable-next-line no-script-url -- input that has to lose its href
  ['JaVaScRiPt:', 'void(0)'],
  ['data:', 'text/html,x'],
  ['vbscript:', 'msgbox(1)'],
];

/** What a URL parser skips: leading C0 controls and spaces, and a tab or newline anywhere. */
const LEADING = ['\t', '\n', '\r', ' ', '\u000e', '\u001f'];
const INSIDE = ['\t', '\n', '\r'];

/** Spells every character of an ASCII string the same way. */
function spellEach(text: string, spell: Spell): string {
  return text.replace(/./gs, (char) => spell(char));
}

function spellings([scheme, rest]: [string, string]): [string, string][] {
  return ONE_PASS.flatMap(([how, spell]) => {
    const spelled = spellEach(scheme, spell);
    const padded = LEADING.map(spell).join('');
    const split = spellEach(scheme.slice(0, 2), spell) + INSIDE.map(spell).join('');
    const tail = spellEach(scheme.slice(2), spell);
    return [
      [`${scheme} in ${how}`, spelled + rest],
      [`${scheme} in ${how}, nothing after it`, spelled],
      [`${scheme} in ${how} after leading controls and spaces`, padded + spelled + rest],
      [`${scheme} in ${how} with a tab, newline and return inside`, split + tail + rest],
    ];
  });
}

/** Each layer escapes every ampersand once more, as `&amp;` or `&#38;`; a browser reads one. */
function layered(value: string, layers: number, ampersand: string): string {
  let current = value;
  for (let layer = 0; layer < layers; layer += 1) current = current.replaceAll('&', ampersand);
  return current;
}

/** Characters and references a browser neither skips nor reads as the scheme character. */
const NOT_A_SCHEME_CHARACTER = [
  '!',
  '&#33;',
  '&#x21;',
  '&#0;',
  '&#xD800;',
  '&#xDFFF;',
  '&#x110000;',
  '&#99999999999999999999;',
  '&#;',
  '&#x;',
  '&colon',
  '&Colon;',
  '&COLON;',
  '&nbsp;',
  '&tab;',
  '&newline;',
  '&NEWLINE;',
  '&Tab',
  '&NewLine',
  // HTML turns a raw U+0000 in an attribute value into U+FFFD, as it does `&#0;`.
  '\u0000',
];

/** A reference as a test title shows it: a raw control character written out. */
const named = (reference: string) => JSON.stringify(reference).slice(1, -1);

const hrefOf = (value: string) => `<a href="${value}">x</a>`;

describe('href scheme reading, generated from the character-reference rules', () => {
  const safe = SAFE_URLS.flatMap(spellings);
  const unsafe = UNSAFE_URLS.flatMap(spellings);
  const nested = [...SAFE_URLS, ...UNSAFE_URLS].flatMap((url) =>
    spellings(url)
      .filter(([form]) => !form.includes('as written'))
      .flatMap(([form, value]) =>
        ['&amp;', '&#38;'].flatMap((ampersand) =>
          Array.from({ length: MAX_DECODE_PASSES + 1 }, (_, i): [string, string] => [
            `${form} behind ${i + 1} more ${ampersand} layer(s)`,
            layered(value, i + 1, ampersand),
          ]),
        ),
      ),
  );
  const broken = SAFE_URLS.flatMap(([scheme, rest]) =>
    NOT_A_SCHEME_CHARACTER.flatMap((reference): [string, string][] => [
      [`${scheme} after ${named(reference)}`, `${reference}${scheme}${rest}`],
      [
        `${scheme} with ${named(reference)} for its colon`,
        `${scheme.slice(0, -1)}${reference}${rest}`,
      ],
    ]),
  );

  // A raw U+0000 behind other leading C0 controls or spaces is still read as U+FFFD, so after
  // those controls are skipped the URL stays relative. Mapping only a leading run of NULs would
  // leave these as http, https or mailto.
  const CONTROL_NAME: Record<string, string> = {
    '\t': 'tab',
    '\n': 'newline',
    '\r': 'return',
    ' ': 'space',
  };
  const controlName = (ch: string) =>
    CONTROL_NAME[ch] ?? `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  // Generated from LEADING so a new leading control cannot drift out of this table.
  // The space-then-tab prefix is kept from the first follow-up rows; it is two characters, not one.
  const NUL_BEHIND_LEADING: [string, string][] = [
    ['a space, a tab, then a raw null', ' \t\0'],
    ...LEADING.flatMap((ch) =>
      ONE_PASS.map(([how, spell]): [string, string] => [
        `${how} of a ${controlName(ch)} then a raw null`,
        `${spell(ch)}\0`,
      ]),
    ),
  ];
  const nulBehind = SAFE_URLS.flatMap(([scheme, rest]) =>
    NUL_BEHIND_LEADING.map(([how, prefix]): [string, string] => [
      `${scheme} after ${how}`,
      `${prefix}${scheme}${rest}`,
    ]),
  );

  // A raw U+0000 after a valid scheme does not change the scheme. The value is emitted as written,
  // including the NUL, which is what the reader sees.
  const nulAfterPrefix: [string, string][] = [
    ['https: with a raw null inside the path', 'https://example.com/\0a'],
    ['http: with a raw null inside the path', 'http://example.com/\0a'],
    ['mailto: with a raw null inside the local part', 'mailto:user\0@example.com'],
    ['HtTpS: with a raw null inside the path', 'HtTpS://example.com/\0a'],
  ];

  it.each([...safe, ...nulAfterPrefix])('keeps %s', (_form, value) => {
    expect(applyBodyFormat(undefined, hrefOf(value), 'full')).toBe(hrefOf(value));
  });

  it.each([...unsafe, ...nested, ...broken, ...nulBehind])('drops %s', (_form, value) => {
    expect(applyBodyFormat(undefined, hrefOf(value), 'full')).toBe('<a>x</a>');
  });

  // The same decoder reads attribute names, which a browser never decodes. These references have
  // no semicolon, so this decoder, not the named-entity pass, reads them.
  // A reference that spells a letter makes an event handler, and so does one that spells no valid
  // character: the name is removed.
  it.each(['&#99', '&#0', '&#55296', '&#57343', '&#1114112'])(
    'removes an attribute named on%sclick',
    (reference) => {
      expect(applyBodyFormat(undefined, `<p on${reference}click="x">Hi</p>`, 'full')).toBe(
        '<p>Hi</p>',
      );
    },
  );

  // One with no digits, or that spells a valid non-letter, leaves the name as written.
  it.each(['&#1114111', '&#55295', '&#57344', '&#;', '&#x;', '&#X;'])(
    'keeps an attribute named on%sclick',
    (reference) => {
      const html = `<p on${reference}click="x">Hi</p>`;
      expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
    },
  );
});

describe('applyBodyFormat', () => {
  it('for full format, keeps an https link and drops a javascript link', () => {
    expect(applyBodyFormat(undefined, '<a href="https://example.com/only">docs</a>', 'full')).toBe(
      '<a href="https://example.com/only">docs</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="mailto:a@example.com">mail</a>', 'full')).toBe(
      '<a href="mailto:a@example.com">mail</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="javascript:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
  });

  it('for full format, drops javascript and data URLs and keeps https and mailto', () => {
    expect(applyBodyFormat(undefined, '<a href="HTTPS://example.com/a?b=1">x</a>', 'full')).toBe(
      '<a href="HTTPS://example.com/a?b=1">x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="Mailto:a@example.com">x</a>', 'full')).toBe(
      '<a href="Mailto:a@example.com">x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="JaVaScRiPt:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="data:text/html,x">x</a>', 'full')).toBe('<a>x</a>');
    expect(applyBodyFormat(undefined, '<a href="vbscript:msgbox(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="java&#10;script:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a/href=https://example.com/docs>x</a>', 'full')).toBe(
      '<a href=https://example.com/docs>x</a>',
    );
    expect(applyBodyFormat(undefined, `<a href="https://example.com/?q='z'">x</a>`, 'full')).toBe(
      `<a href="https://example.com/?q='z'">x</a>`,
    );
    expect(applyBodyFormat(undefined, `<a href='https://example.com/?q="z"'>x</a>`, 'full')).toBe(
      `<a href='https://example.com/?q="z"'>x</a>`,
    );
  });
});

describe('applyBodyFormat full format, attributes that fetch a remote resource', () => {
  // Each value is written with its quotes, as it appears after the equals sign.
  const HREF_KEPT: [string, string][] = [
    ['an https URL', '"https://example.com/"'],
    ['an http URL', '"http://example.com/"'],
    ['a mailto URL', '"mailto:a@example.com"'],
    ['an upper-case scheme', '"HTTPS://example.com/"'],
    ['a space-padded https URL', '" https://example.com/ "'],
    ['an entity-encoded https scheme', '"&#104;ttps://example.com/"'],
    ['an https scheme entity-encoded without a semicolon', '"&#104ttps://example.com/"'],
    ['an https scheme as a hex reference', '"&#x68;ttps://example.com/"'],
    ['an https scheme as an upper-case hex reference', '"&#X68;ttps://example.com/"'],
    [
      'an https URL whose colon is a hex reference with a letter digit',
      '"https&#x3a;//example.com/"',
    ],
    ['an https URL padded with a tab and a newline', '"\thttps://example.com/\n"'],
    ['an https URL after a tab written as a numeric reference', '"&#9;https://example.com/"'],
    ['an https URL after a space written as a numeric reference', '"&#32;https://example.com/"'],
    ['an https URL after a control character and a space', '"&#1; https://example.com/"'],
  ];
  const HREF_DROPPED: [string, string][] = [
    // A browser decodes an attribute value once, so these read as relative URLs, not https.
    ['an https scheme behind a second encoding layer', '"&amp;#104;ttps://evil.example/"'],
    ['an https scheme behind a third encoding layer', '"&amp;amp;#104;ttps://evil.example/"'],
    ['an https scheme behind a numeric second layer', '"&#38;#104;ttps://evil.example/"'],
    ['an https scheme behind a hex second layer', '"&#x26;#x68;ttps://evil.example/"'],
    ['an https URL after a non-breaking space', '"\u00a0https://evil.example/"'],
    ['an https URL after a named non-breaking space', '"&nbsp;https://evil.example/"'],
    ['an https URL after an exclamation mark', '"!https://evil.example/"'],
    // A browser reads an invalid numeric reference as U+FFFD, which a URL parser keeps.
    ['an https URL after a null reference', '"&#0;https://evil.example/"'],
    ['an https URL after a surrogate reference', '"&#xD800;https://evil.example/"'],
    ['an https URL after an out-of-range reference', '"&#x110000;https://evil.example/"'],
    ['a javascript URL', '"javascript:alert(1)"'],
    ['a mixed-case javascript URL', '"JaVaScRiPt:alert(1)"'],
    [
      'a javascript URL that names an https URL later',
      '"javascript:location=\'https://evil.example/\'"',
    ],
    ['a data URL', '"data:text/html,x"'],
    ['a vbscript URL', '"vbscript:msgbox(1)"'],
    ['a protocol-relative URL', '"//evil.example/a"'],
    ['a root-relative path', '"/local"'],
    ['a relative path', '"local.html"'],
    ['an empty value', '""'],
  ];
  const HREF_SPELLINGS = [
    'href',
    'HREF',
    '&#104;ref',
    '&#104ref',
    '&amp;#104;ref',
    '&amp;amp;#104;ref',
    '&amp;amp;amp;#104;ref',
  ];

  it.each(HREF_SPELLINGS.flatMap((name) => HREF_KEPT.map(([form, value]) => [name, form, value])))(
    'keeps %s with %s',
    (name, _form, value) => {
      const html = `<a ${name}=${value}>x</a>`;
      expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
    },
  );

  it.each(
    HREF_SPELLINGS.flatMap((name) => HREF_DROPPED.map(([form, value]) => [name, form, value])),
  )('drops %s with %s', (name, _form, value) => {
    expect(applyBodyFormat(undefined, `<a ${name}=${value}>x</a>`, 'full')).toBe('<a>x</a>');
  });
});
