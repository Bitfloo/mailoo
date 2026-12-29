/**
 * Decode email HTML and drop event-handler, style and remote-fetch attributes and unsafe links.
 */

/**
 * Each pass decodes one entity layer and then strips tags that layer exposed.
 * Three passes drop a tag written as `&amp;amp;lt;script&amp;amp;gt;`; two leave
 * `&lt;script&gt;`. Further layers stay as text so decoding has a ceiling.
 */
export const MAX_DECODE_PASSES = 3;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

export function isSpace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t' || char === '\f';
}

export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

const EVENT_HANDLER_NAME = /^on[a-z]+$/i;
const STYLE_NAME = /^style$/i;
/**
 * Attributes a renderer fetches or sends to on its own: loads without a click, and `ping` /
 * `formaction` / `action` on one. Dropped whatever the value, since an https URL still tracks.
 */
export const FETCH_ATTRIBUTE_NAMES = Object.freeze([
  'src',
  'srcset',
  'lowsrc',
  'dynsrc',
  'background',
  'poster',
  'ping',
  'action',
  'formaction',
  'xlink:href',
  'data',
  'codebase',
  'imagesrcset',
  'manifest',
]);
const fetchAttributes = new Set(FETCH_ATTRIBUTE_NAMES);
/** A link the reader has to follow; kept only for these schemes. */
const LINK_ATTR_NAME = /^href$/i;
const SAFE_URL_VALUE = /^(?:https?:|mailto:)/i;

/**
 * HTML consumes a numeric character reference without a semicolon
 * (`on&#99lick` is `onclick`). Named references stay semicolon-terminated
 * so `&amp` inside a word is left alone. A reference to no valid character
 * (zero, a surrogate, past U+10FFFF) becomes `invalid`.
 */
function decodeNumericReferences(input: string, invalid = ''): string {
  return input.replace(/&#(x[0-9a-f]+|\d+);?/gi, (_entity, body: string) => {
    const hex = body.startsWith('x') || body.startsWith('X');
    const digits = hex ? body.slice(1) : body;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return invalid;
    // A lone surrogate is not a character, so it reads like any other invalid reference.
    if (code >= 0xd800 && code <= 0xdfff) return invalid;
    return String.fromCodePoint(code);
  });
}

/**
 * A URL parser strips leading C0 controls and spaces (code points up to U+0020) and nothing else:
 * a non-breaking space, which String.prototype.trim also removes, stays and makes the URL
 * relative. Only the start matters here, since the scheme check reads the start.
 */
function stripLeadingUrlSpace(url: string): string {
  let start = 0;
  while (start < url.length && url.charCodeAt(start) <= 0x20) start += 1;
  return url.slice(start);
}

/**
 * An attribute value read as a browser reads a URL in it: references decoded once, leading C0
 * controls and spaces skipped, and every tab and newline removed. A raw U+0000 becomes U+FFFD
 * first, as the HTML tokenizer makes it, so it is not skipped as a leading control. The named
 * references go next; what they spell holds no `&`, so the numeric pass after them still reads a
 * single layer.
 */
function readUrl(value: string): string {
  // The only named references that spell a scheme character or one a URL parser skips; HTML
  // matches their names case-sensitively and needs the semicolon.
  const named = value
    .replaceAll('\0', '\uFFFD')
    .replaceAll('&colon;', ':')
    .replaceAll('&Tab;', '\t')
    .replaceAll('&NewLine;', '\n');
  return stripLeadingUrlSpace(decodeNumericReferences(named, '\uFFFD')).replace(/[\t\n\r]/g, '');
}

function decodeBounded(input: string): string {
  let current = input;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    const next = decodeNumericReferences(decodeEntities(current));
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * The characters HTML calls an error in an attribute name. Written back after the attribute in
 * front was dropped, `="` would open a quoted value that swallows the tags behind it.
 */
const BROKEN_NAME = /["'<=]/;

function dropAttribute({ name, value }: Attribute): boolean {
  if (BROKEN_NAME.test(name)) return true;
  const decodedName = decodeBounded(name);
  if (EVENT_HANDLER_NAME.test(decodedName) || STYLE_NAME.test(decodedName)) return true;
  if (fetchAttributes.has(decodedName.toLowerCase())) return true;
  if (value === undefined) return false;
  // The value is emitted as written and a browser decodes it once, so the scheme is read after
  // one pass; an href that turns into http, https or mailto only after more passes is dropped. A
  // browser reads an invalid reference as U+FFFD, which keeps the URL relative.
  return LINK_ATTR_NAME.test(decodedName) && !SAFE_URL_VALUE.test(readUrl(value));
}

export interface Attribute {
  name: string;
  value: string | undefined;
  /** The attribute as the mail wrote it, with white space in front. */
  written: string;
}

function skipWhile(html: string, start: number, matches: (char: string) => boolean): number {
  let i = start;
  while (i < html.length && matches(html[i] ?? '')) i += 1;
  return i;
}

const isGap = (char: string) => isSpace(char) || char === '/';

/**
 * The attributes from `start` to the `>` that ends the tag, or undefined when the input ends
 * inside the tag. Follows the tokenizer states of the HTML standard (section 13.2.5): the text
 * after a tag is only what a browser reads as text if both end the tag at the same `>`. A quote
 * opens a value only as the first non-whitespace character after `=`. Elsewhere it belongs
 * to a name or an unquoted value.
 */
export function readAttributes(
  html: string,
  start: number,
): { attributes: Attribute[]; end: number } | undefined {
  const attributes: Attribute[] = [];
  let i = start;
  while (i < html.length) {
    const nameStart = skipWhile(html, i, isGap);
    if (html[nameStart] === '>') return { attributes, end: nameStart + 1 };
    const gap = html.slice(i, nameStart).replaceAll('/', '') || ' ';
    // An equals sign in first place is part of the name.
    i = skipWhile(html, nameStart + 1, (char) => !isGap(char) && char !== '>' && char !== '=');
    const name = html.slice(nameStart, i);
    let value: string | undefined;
    const equals = skipWhile(html, i, isSpace);
    if (html[equals] === '=') {
      const valueStart = skipWhile(html, equals + 1, isSpace);
      const quote = html[valueStart];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, valueStart + 1);
        if (close === -1) return undefined;
        value = html.slice(valueStart + 1, close);
        i = close + 1;
      } else {
        i = skipWhile(html, valueStart, (char) => !isSpace(char) && char !== '>');
        value = html.slice(valueStart, i);
      }
    }
    attributes.push({ name, value, written: gap + html.slice(nameStart, i) });
  }
  return undefined;
}

/**
 * The attributes a rendered mail may keep, as written. Angle brackets in a value are escaped:
 * a body cut by maxLength can end inside a quoted value, and the markup after it would then be
 * read from the middle of this one.
 */
export function sanitizeAttributes(attributes: Attribute[]): string {
  return attributes
    .filter((attribute) => !dropAttribute(attribute))
    .map(({ written }) => written.replaceAll('<', '&lt;').replaceAll('>', '&gt;'))
    .join('');
}
