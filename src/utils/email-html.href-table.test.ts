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
