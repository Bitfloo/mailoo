import type { FetchMessageObject, ImapFlow } from 'imapflow';
import { decodePartPrefix, looksLikeRawMime, stripHtml } from '../utils/email-body.js';
import MAX_MIME_DEPTH from '../utils/mime-depth.js';

export function hasAttachments(bodyStructure: unknown, depth = 0): boolean {
  if (!bodyStructure || typeof bodyStructure !== 'object' || depth > MAX_MIME_DEPTH) return false;
  const bs = bodyStructure as Record<string, unknown>;
  if (bs.disposition === 'attachment') return true;
  if (Array.isArray(bs.childNodes)) {
    return bs.childNodes.some((child: unknown) => hasAttachments(child, depth + 1));
  }
  return false;
}

export function mimeTypeOf(bs: Record<string, unknown>): string {
  const raw = String(bs.type ?? '');
  if (raw.includes('/')) return raw.toLowerCase();
  const subtype = String(bs.subtype ?? '');
  if (raw && subtype) return `${raw.toLowerCase()}/${subtype.toLowerCase()}`;
  return raw.toLowerCase();
}

export interface TextMimeLeaf {
  part: string;
  node: Record<string, unknown>;
  /**
   * `part` is a message/rfc822 part whose body is this one text part. Its section is the whole
   * encapsulated message, header block first, which is not decoded: the reader cuts the headers
   * off and decodes the rest by `node`.
   */
  wholeMessage?: true;
}

interface TextMimeLeaves {
  plain?: TextMimeLeaf;
  html?: TextMimeLeaf;
}

/** A message/rfc822 part the body walk passed, to be read when the enclosing message has no text. */
interface EmbeddedMessage {
  part: string;
  body: Record<string, unknown>;
  depth: number;
}

/**
 * The leaves findTextMimeParts names, with their bodyStructure nodes: a listing preview is
 * decoded by the encoding and charset of the node its part was fetched from. Attachments and
 * message/* parts are not text of this message; each message/rfc822 that is not an attachment is
 * added to `embedded` for findTextMimeLeaves to fall back on.
 */
function collectTextMimeLeaves(
  bodyStructure: unknown,
  partPath: string,
  depth: number,
  embedded: EmbeddedMessage[],
): TextMimeLeaves {
  if (!bodyStructure || typeof bodyStructure !== 'object' || depth > MAX_MIME_DEPTH) return {};
  const bs = bodyStructure as Record<string, unknown>;
  const mime = mimeTypeOf(bs);
  if (bs.disposition === 'attachment') return {};
  if (mime.startsWith('message/')) {
    const [body] = Array.isArray(bs.childNodes) ? bs.childNodes : [];
    // imapflow numbers the body of a root message/rfc822 as if it were the message itself.
    if (
      mime === 'message/rfc822' &&
      typeof bs.part === 'string' &&
      body &&
      typeof body === 'object'
    ) {
      embedded.push({ part: bs.part, body: body as Record<string, unknown>, depth });
    }
    return {};
  }

  const currentPart = (typeof bs.part === 'string' && bs.part ? bs.part : partPath) || '1';
  const here: TextMimeLeaves = {};
  if (mime === 'text/plain') here.plain = { part: currentPart, node: bs };
  if (mime === 'text/html') here.html = { part: currentPart, node: bs };

  if (!Array.isArray(bs.childNodes)) return here;

  return bs.childNodes.reduce<TextMimeLeaves>((acc, child: unknown, i: number) => {
    const childRecord = child as Record<string, unknown> | undefined;
    const childPart =
      (typeof childRecord?.part === 'string' && childRecord.part) ||
      (currentPart && currentPart !== '1' ? `${currentPart}.${i + 1}` : String(i + 1));
    const nested = collectTextMimeLeaves(child, childPart, depth + 1, embedded);
    return {
      plain: acc.plain ?? nested.plain,
      html: acc.html ?? nested.html,
    };
  }, here);
}

/** The leaf for the text of a message/rfc822 part whose body is that one text part. */
function wholeMessageLeaf(part: string, leaf: TextMimeLeaf | undefined): TextMimeLeaf | undefined {
  return leaf && { ...leaf, part, wholeMessage: true };
}

/**
 * What the walk names for a message: its own text, else the text of the first message inside it.
 *
 * imapflow numbers the body of an encapsulated multipart message as RFC 3501 does (2.1, 2.2). It
 * gives a single-part body the number of its wrapper, whose section is the whole encapsulated
 * message with its headers, so that is a leaf of its own kind. A body that is itself
 * message/rfc822 shares the number too and is left unread.
 */
export function findTextMimeLeaves(
  bodyStructure: unknown,
  partPath = '',
  depth = 0,
): TextMimeLeaves {
  const embedded: EmbeddedMessage[] = [];
  const own = collectTextMimeLeaves(bodyStructure, partPath, depth, embedded);
  if (own.plain || own.html) return own;
  // Never plain from one message and html from another: the first embedded message with text wins.
  // eslint-disable-next-line no-restricted-syntax -- stop at the first matching message
  for (const { part, body, depth: at } of embedded) {
    const mime = mimeTypeOf(body);
    const multipart = mime.startsWith('multipart/');
    if (multipart || mime.startsWith('text/')) {
      const leaves = findTextMimeLeaves(body, part, at + 1);
      if (leaves.plain || leaves.html) {
        if (multipart) return leaves;
        return {
          plain: wholeMessageLeaf(part, leaves.plain),
          html: wholeMessageLeaf(part, leaves.html),
        };
      }
    }
  }
  return {};
}

/**
 * Extra octets fetched ahead of the text (or preview) ceiling of an encapsulated
 * message, so a long header block does not eat the text after it. The blank line
 * that ends the headers is searched in the whole download: this many bytes plus
 * the ceiling. A blank line past this many bytes still yields the body; when no
 * blank line is in the window, the text is left unread.
 */
export const EMBEDDED_HEADERS_MAX_BYTES = 64 * 1024;

/** The octets after the header block of a message, or undefined when no blank line ends it. */
export function messageBody(message: Buffer): Buffer | undefined {
  // No header at all: the message starts with the blank line.
  if (message[0] === 0x0a) return message.subarray(1);
  if (message[0] === 0x0d && message[1] === 0x0a) return message.subarray(2);
  const ends = [
    { at: message.indexOf('\r\n\r\n'), length: 4 },
    { at: message.indexOf('\n\n'), length: 2 },
  ].filter(({ at }) => at >= 0);
  const [first] = ends.sort((x, y) => x.at - y.at);
  return first && message.subarray(first.at + first.length);
}

/** A text leaf's octets as text, by the transfer encoding and charset its bodyStructure node gives. */
export function decodeLeafText(octets: Buffer, leaf: TextMimeLeaf): string {
  const { encoding, parameters } = leaf.node;
  return decodePartPrefix(
    octets,
    typeof encoding === 'string' ? encoding : undefined,
    (parameters as Record<string, string> | undefined)?.charset,
  );
}

const PREVIEW_MAX_CHARS = 200;
/**
 * Octets of a listed message's text part fetched for its preview. Dense text costs at most 12.5
 * octets a character, the quoted-printable worst case: up to 4 octets of UTF-8 written as 3-octet
 * escapes, and a 3-octet soft break per 72 such octets on 76-column lines. PREVIEW_MAX_CHARS
 * characters fit with room left for white space or markup ahead of the text; text that starts
 * past the cap gets no preview.
 */
export const PREVIEW_PART_MAX_BYTES = 4096;

export function cleanPreviewCandidate(raw: string): string | undefined {
  let text = raw;
  // If candidate starts with a MIME boundary, skip boundary + MIME part headers
  for (let depth = 0; depth < 3 && text.trimStart().startsWith('--'); depth += 1) {
    const trimmed = text.trimStart();
    const partBodySep = trimmed.indexOf('\r\n\r\n');
    const lfPartSep = trimmed.indexOf('\n\n');
    if (partBodySep >= 0) {
      text = trimmed.slice(partBodySep + 4);
    } else if (lfPartSep >= 0) {
      text = trimmed.slice(lfPartSep + 2);
    } else {
      break;
    }
  }
  const nextBoundary = text.search(/\r?\n--[^\s]/);
  if (nextBoundary >= 0) {
    text = text.slice(0, nextBoundary);
  }
  if (looksLikeRawMime(text)) return undefined;
  const stripped = stripHtml(text).replace(/\s+/g, ' ').trim();
  return stripped ? stripped.slice(0, PREVIEW_MAX_CHARS) : undefined;
}

/** The preview of one listed message from the octets its section FETCH returned. */
function previewOf(octets: Buffer, leaf: TextMimeLeaf): string | undefined {
  // A server that ignores the partial FETCH sends the whole part; only the prefix is read.
  const body = leaf.wholeMessage ? messageBody(octets) : octets;
  if (!body) return undefined;
  return cleanPreviewCandidate(decodeLeafText(body.subarray(0, PREVIEW_PART_MAX_BYTES), leaf));
}

/** One section of listed messages, fetched with one FETCH. */
interface PreviewSection {
  section: string;
  maxLength: number;
  leaves: Map<number, TextMimeLeaf>;
}

/**
 * Previews of listed messages by UID. Each text section the page uses is fetched once for all
 * its messages, cut at PREVIEW_PART_MAX_BYTES, so a page of single-part mail costs one FETCH.
 * A single-part embedded message starts with its headers. Give that section extra
 * room for the headers and fetch it separately from ordinary text at the same part number.
 * The answers are read one message at a time, as imapflow's fetch() hands them over, so an
 * oversized answer is dropped before the next one arrives.
 */
export async function fetchPreviews(
  client: ImapFlow,
  rows: FetchMessageObject[],
): Promise<Map<number, string>> {
  const sections = new Map<string, PreviewSection>();
  rows.forEach((row) => {
    const { plain, html } = findTextMimeLeaves(row.bodyStructure);
    const leaf = plain ?? html;
    if (!leaf) return;
    // A single-part body is fetched as TEXT, as imapflow's download() fetches it.
    const section = row.bodyStructure?.childNodes ? leaf.part : 'TEXT';
    const maxLength = leaf.wholeMessage
      ? EMBEDDED_HEADERS_MAX_BYTES + PREVIEW_PART_MAX_BYTES
      : PREVIEW_PART_MAX_BYTES;
    const key = `${maxLength}:${section}`;
    const entry = sections.get(key) ?? { section, maxLength, leaves: new Map() };
    sections.set(key, entry);
    entry.leaves.set(row.uid, leaf);
  });

  const previews = new Map<number, string>();
  /* eslint-disable no-await-in-loop, no-restricted-syntax -- one FETCH at a time per connection */
  for (const { section, maxLength, leaves } of sections.values()) {
    try {
      for await (const { uid, bodyParts } of client.fetch(
        [...leaves.keys()].join(','),
        { uid: true, bodyParts: [{ key: section, start: 0, maxLength }] },
        { uid: true },
      )) {
        const leaf = leaves.get(uid);
        const octets = bodyParts?.get(section.toLowerCase());
        // Typed Map<string, Buffer>, but imapflow answers a NIL section with false.
        const preview = leaf && Buffer.isBuffer(octets) ? previewOf(octets, leaf) : undefined;
        if (preview) previews.set(uid, preview);
      }
    } catch {
      // A preview must never cost the listing: a refused section, or one that failed at a later
      // message, leaves the messages it had not answered without one.
    }
  }
  /* eslint-enable no-await-in-loop, no-restricted-syntax */
  return previews;
}
