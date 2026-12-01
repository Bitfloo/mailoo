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
const FETCH_ATTR_NAME =
  /^(?:src|srcset|lowsrc|dynsrc|background|poster|ping|action|formaction|xlink:href|data|codebase|imagesrcset|manifest)$/i;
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

function dropAttribute(name: string, value: string | undefined): boolean {
  const decodedName = decodeBounded(name);
  if (EVENT_HANDLER_NAME.test(decodedName) || STYLE_NAME.test(decodedName)) return true;
  if (FETCH_ATTR_NAME.test(decodedName)) return true;
  if (value === undefined) return false;
  // The value is emitted as written and a browser decodes it once, so the scheme is read after
  // one pass; an href that turns into http, https or mailto only after more passes is dropped. A
  // browser reads an invalid reference as U+FFFD, which keeps the URL relative.
  return LINK_ATTR_NAME.test(decodedName) && !SAFE_URL_VALUE.test(readUrl(value));
}

interface ScannedAttribute {
  end: number;
  kept: string;
  drop: boolean;
}

function scanAttribute(input: string, start: number): ScannedAttribute {
  let i = start;
  while (i < input.length && isSpace(input[i] ?? '')) i += 1;
  const nameStart = i;
  while (i < input.length) {
    const ch = input[i] ?? '';
    if (isSpace(ch) || ch === '=' || ch === '/' || ch === '"' || ch === "'") break;
    i += 1;
  }
  const name = input.slice(nameStart, i);
  if (!name) {
    const end = Math.min(input.length, i + 1);
    const separator = (input[i] ?? '') === '/';
    return { end, kept: separator ? '' : input.slice(start, end), drop: false };
  }
  const afterName = i;
  while (i < input.length && isSpace(input[i] ?? '')) i += 1;
  if ((input[i] ?? '') !== '=') {
    return {
      end: afterName,
      kept: input.slice(start, afterName),
      drop: dropAttribute(name, undefined),
    };
  }
  i += 1;
  while (i < input.length && isSpace(input[i] ?? '')) i += 1;
  const quote = input[i];
  let value = '';
  if (quote === '"' || quote === "'") {
    i += 1;
    const valueStart = i;
    while (i < input.length && input[i] !== quote) i += 1;
    value = input.slice(valueStart, i);
    if (i < input.length) i += 1;
  } else {
    const valueStart = i;
    while (i < input.length && !isSpace(input[i] ?? '')) i += 1;
    value = input.slice(valueStart, i);
  }
  return { end: i, kept: input.slice(start, i), drop: dropAttribute(name, value) };
}

/**
 * Event-handler attributes may sit directly against the previous quoted value
 * (`class="x"onerror=alert(1)`). A whitespace-only strip leaves that handler in place.
 * Attribute values are copied whole, so the letters "on" inside them stay.
 */
export function sanitizeAttributes(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const scanned = scanAttribute(source, i);
    if (scanned.end <= i) break;
    if (!scanned.drop && scanned.kept) {
      const needsSpace = !isSpace(scanned.kept[0] ?? '') && !isSpace(out.at(-1) ?? '');
      out += needsSpace ? ` ${scanned.kept}` : scanned.kept;
    }
    i = scanned.end;
  }
  return out;
}
