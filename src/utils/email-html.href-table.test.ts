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
  ['named references where HTML has one', (char) => NAMED[char] ?? char],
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
];

const hrefOf = (value: string) => `<a href="${value}">x</a>`;
const kept = (value: string) => applyBodyFormat(undefined, hrefOf(value), 'full') === hrefOf(value);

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
      [`${scheme} after ${reference}`, `${reference}${scheme}${rest}`],
      [`${scheme} with ${reference} for its colon`, `${scheme.slice(0, -1)}${reference}${rest}`],
    ]),
  );

  it.each(safe)('keeps %s', (_form, value) => {
    expect(kept(value)).toBe(true);
  });

  it.each([...unsafe, ...nested, ...broken])('drops %s', (_form, value) => {
    expect(applyBodyFormat(undefined, hrefOf(value), 'full')).toBe('<a>x</a>');
  });

  // The same decoder reads attribute names, which a browser never decodes: a reference that
  // spells a letter makes an event handler and is removed, so is one that spells no valid
  // character, and one with no digits or that spells a non-letter leaves the name as written.
  // These references have no semicolon, so this decoder, not the named-entity pass, reads them.
  const NAME_REFERENCES: [string, boolean][] = [
    ['&#99', false],
    ['&#0', false],
    ['&#55296', false],
    ['&#57343', false],
    ['&#1114112', false],
    ['&#1114111', true],
    ['&#55295', true],
    ['&#57344', true],
    ['&#;', true],
    ['&#x;', true],
    ['&#X;', true],
  ];
  it.each(NAME_REFERENCES)('keeps an attribute named on%sclick: %s', (reference, keeps) => {
    const html = `<p on${reference}click="x">Hi</p>`;
    expect(applyBodyFormat(undefined, html, 'full')).toBe(keeps ? html : '<p>Hi</p>');
  });
});
