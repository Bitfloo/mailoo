/**
 * IMAP service — pure business logic for email read operations.
 *
 * No MCP dependency — fully unit-testable.
 */

import { join } from 'node:path';
import type { FetchMessageObject, ImapFlow } from 'imapflow';
import { z } from 'zod';
import type { IConnectionManager } from '../connections/types.js';
import { sanitizeAttachmentFilename } from '../safety/local-paths.js';
import { delimitUntrusted } from '../safety/untrusted-content.js';
import {
  bulkUidSet,
  parseMessageUid,
  sanitizeMailboxName,
  sanitizeSearchQuery,
  validateLabelName,
} from '../safety/validation.js';
import type {
  AttachmentMeta,
  BulkResult,
  Contact,
  DailyVolume,
  Email,
  EmailAddress,
  EmailMeta,
  EmailStats,
  LabelInfo,
  Mailbox,
  OutgoingAttachment,
  PaginatedResult,
  QuotaInfo,
  SenderStat,
} from '../types/index.js';
import { parseSenderAuth } from '../utils/auth-headers.js';
import {
  BASE64_QUANTUM_BYTES,
  BASE64_QUANTUM_CHARS,
  decodePartPrefix,
  looksLikeRawMime,
  MAX_HTML_INPUT_CHARS,
  preferRicherPlain,
  stripHtml,
} from '../utils/email-body.js';
import formatSize from '../utils/format-size.js';
import toIsoDate from '../utils/iso-date.js';
import compileRfc822 from '../utils/mail-compose.js';
import MAX_MIME_DEPTH from '../utils/mime-depth.js';
import ensurePrivateDir, {
  assertOwnDirectory,
  tightenFilesIn,
  writePrivateFile,
} from '../utils/private-dir.js';
import {
  checkUidValidity,
  fetchPresentUids,
  requireMessage,
  requireSelectiveRemoval,
} from './imap-writes.js';
import type { LabelStrategy } from './label-strategy.js';
import { detectLabelStrategy } from './label-strategy.js';
import type { SavedAttachment } from './local-calendar.service.js';
import lockMailbox from './mailbox-lock.js';
import { resolveOutgoingAttachments } from './outgoing-attachments.js';
import assertMailboxRemovable from './protected-mailboxes.js';

// ---------------------------------------------------------------------------
// Helpers (must be defined before ImapService)
// ---------------------------------------------------------------------------

async function createMissingMailbox(
  client: ImapFlow,
  mailboxPath: string,
  mailboxes: readonly { path: string }[],
): Promise<void> {
  if (mailboxes.some((mailbox) => mailbox.path === mailboxPath)) return;
  try {
    await client.mailboxCreate(mailboxPath);
  } catch (error) {
    // Another writer may have created it after LIST. A permission failure still has to surface.
    if (!(await client.list()).some((mailbox) => mailbox.path === mailboxPath)) throw error;
  }
}

/**
 * The `details.problems` of a SEARCH answer imapflow could not read in full, or null when the
 * error is something else (a lost connection, an unexpected failure). A NO or BAD rejection is
 * not an error here: imapflow resolves it as no match.
 */
function searchAnswerProblems(error: unknown): string[] | null {
  const { code, details } = (error ?? {}) as {
    code?: string;
    details?: { problems?: unknown };
  };
  if (code !== 'InvalidSearchResponse' || !Array.isArray(details?.problems)) return null;
  return details.problems.filter((problem): problem is string => typeof problem === 'string');
}

/**
 * Runs a UID SEARCH and says whether the match set was cut short.
 *
 * Why: imapflow keeps at most EXPANDED_RANGE_LIMIT (2^24) UIDs from one SEARCH answer and, without
 * `strict`, resolves with the shortened list after only logging a warning. A mailbox past that
 * ceiling would otherwise read as complete, so a caller cannot tell a partial match set from a
 * full one. The strict call names the problem; the lenient retry then supplies what the answer
 * held. Only a set the library admits it shortened or trimmed is flagged: an empty answer, an
 * unrelated junk line or a malformed ESEARCH item keeps the pre-existing best-effort result, so
 * normal mailboxes see no new failures.
 */
async function searchUids(
  client: ImapFlow,
  criteria: Record<string, unknown>,
): Promise<{ uids: number[]; truncated: boolean }> {
  try {
    const result = await client.search(criteria, { uid: true, strict: true });
    return { uids: Array.isArray(result) ? result : [], truncated: false };
  } catch (error) {
    const problems = searchAnswerProblems(error);
    if (!problems) throw error;
    const partial = await client.search(criteria, { uid: true });
    return {
      uids: Array.isArray(partial) ? partial : [],
      truncated: problems.includes('result truncated') || problems.includes('entries discarded'),
    };
  }
}

// imapflow can omit invalid dates. Date alone also normalizes 30 February into March.
const searchDateInput = z.union([z.iso.date(), z.iso.datetime({ offset: true, local: true })]);

function searchDate(name: 'since' | 'before', value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (!searchDateInput.safeParse(value).success || Number.isNaN(date.getTime())) {
    throw new Error(`${name} must be an ISO 8601 date such as 2026-10-01, got "${value}"`);
  }
  return date;
}

// IMAP compares whole bytes strictly. Rounding to nearest would drop an
// eligible message just below a fractional upper bound or just above a lower one.
function searchSize(kind: 'larger' | 'smaller', kib: number): number {
  const bytes = kib * 1024;
  const limit = kind === 'larger' ? Math.floor(bytes) : Math.ceil(bytes);
  if (!Number.isSafeInteger(limit)) throw new Error('Invalid IMAP search size');
  // imapflow omits zero. SMALLER 1 excludes every nonempty message.
  return Math.max(kind === 'larger' ? 0 : 1, limit);
}

function parseAddress(addr: { name?: string; address?: string } | undefined): EmailAddress {
  return {
    name: addr?.name ?? undefined,
    address: addr?.address ?? 'unknown',
  };
}

function parseAddresses(addrs: { name?: string; address?: string }[] | undefined): EmailAddress[] {
  if (!addrs) return [];
  return addrs.map(parseAddress);
}

/** IMAP servers repeat From as the ENVELOPE reply-to when the message has no Reply-To header. */
function replyToOf(
  envelope: Record<string, unknown>,
  from: EmailAddress,
): EmailAddress[] | undefined {
  const replyTo = parseAddresses(
    (envelope.replyTo as Record<string, string>[] | undefined)?.filter((a) => a.address),
  );
  const isFrom = replyTo.every((a) => a.address.toLowerCase() === from.address.toLowerCase());
  return isFrom ? undefined : replyTo;
}

function hasAttachments(bodyStructure: unknown, depth = 0): boolean {
  if (!bodyStructure || typeof bodyStructure !== 'object' || depth > MAX_MIME_DEPTH) return false;
  const bs = bodyStructure as Record<string, unknown>;
  if (bs.disposition === 'attachment') return true;
  if (Array.isArray(bs.childNodes)) {
    return bs.childNodes.some((child: unknown) => hasAttachments(child, depth + 1));
  }
  return false;
}

function mimeTypeOf(bs: Record<string, unknown>): string {
  const raw = String(bs.type ?? '');
  if (raw.includes('/')) return raw.toLowerCase();
  const subtype = String(bs.subtype ?? '');
  if (raw && subtype) return `${raw.toLowerCase()}/${subtype.toLowerCase()}`;
  return raw.toLowerCase();
}

/**
 * Content-Type and Content-Disposition parameters of a part; the disposition's
 * value wins on a shared key. imapflow sets dispositionParameters whenever that
 * header carries any parameter, so it may hold a size= and no filename.
 */
function partParameters(bs: Record<string, unknown>): Record<string, string> {
  return {
    ...(bs.parameters as Record<string, string> | undefined),
    ...(bs.dispositionParameters as Record<string, string> | undefined),
  };
}

interface AttachmentPart extends Pick<AttachmentMeta, 'filename' | 'mimeType'> {
  /** IMAP part number (BODY[part]); empty for the root of a single-part message. */
  part: string;
  /**
   * BODYSTRUCTURE size: octets in the transfer encoding, not decoded (RFC 3501 section 7.4.2).
   * Undefined when the server reported none, or nothing a size can be.
   */
  encodedSize: number | undefined;
  /** Content-Transfer-Encoding, which imapflow lowercases; empty when the part has none. */
  encoding: string;
}

/** A BODYSTRUCTURE size the size caps can trust: a safe, non-negative integer. */
function reportedSize(size: unknown): number | undefined {
  return Number.isSafeInteger(size) && (size as number) >= 0 ? (size as number) : undefined;
}

/**
 * Every attachment with its MIME part number, in BODYSTRUCTURE order. A filename
 * is not unique within a message, so a download needs the part number.
 */
function listAttachmentParts(bodyStructure: unknown, partPath = '', depth = 0): AttachmentPart[] {
  const attachments: AttachmentPart[] = [];
  if (!bodyStructure || typeof bodyStructure !== 'object' || depth > MAX_MIME_DEPTH) {
    return attachments;
  }

  const bs = bodyStructure as Record<string, unknown>;
  const effectivePath = (bs.part as string | undefined) ?? partPath;
  if (bs.disposition === 'attachment') {
    const params = partParameters(bs);
    attachments.push({
      filename: params.filename ?? params.name ?? 'unnamed',
      mimeType: mimeTypeOf(bs) || 'application/octet-stream',
      part: effectivePath,
      encodedSize: reportedSize(bs.size),
      encoding: typeof bs.encoding === 'string' ? bs.encoding : '',
    });
  }

  if (Array.isArray(bs.childNodes)) {
    (bs.childNodes as unknown[]).forEach((child, i) => {
      const childPart = effectivePath ? `${effectivePath}.${i + 1}` : String(i + 1);
      attachments.push(...listAttachmentParts(child, childPart, depth + 1));
    });
  }

  return attachments;
}

/** RFC 2045 section 6.8: a base64 line holds at most 76 characters. */
const BASE64_LINE_CHARS = 76;
/** The CRLF that separates lines (RFC 2045 section 2.10). */
const CRLF_OCTETS = 2;

/**
 * Decoded size of a base64 part from the size the server reports: a full line, 76
 * characters and a CRLF, is 78 octets that carry 57 bytes. Within 3 bytes for
 * 76-character CRLF-wrapped bodies, the layout nodemailer and most mail clients write.
 * Base64 written without line breaks comes out low, by about 2.6% on a large part.
 */
export function decodedBase64Size(encodedSize: number): number {
  const lineOctets = BASE64_LINE_CHARS + CRLF_OCTETS;
  const lineBytes = (BASE64_LINE_CHARS / BASE64_QUANTUM_CHARS) * BASE64_QUANTUM_BYTES;
  return Math.round((encodedSize * lineBytes) / lineOctets);
}

/** Most bytes whose base64 form, 4 characters for each 3 bytes or part of them, fits in `limit`. */
function largestBase64Fit(limit: number): number {
  return Math.floor(limit / BASE64_QUANTUM_CHARS) * BASE64_QUANTUM_BYTES;
}

function attachmentMeta({
  filename,
  mimeType,
  encodedSize,
  encoding,
}: AttachmentPart): AttachmentMeta {
  // get_email lists an attachment whose size the server left out as 0, as it always has.
  const size = encodedSize ?? 0;
  // Quoted-printable keeps the reported size: unlike base64, its overhead depends on the content.
  if (encoding !== 'base64') return { filename, mimeType, size };
  return { filename, mimeType, size: decodedBase64Size(size), sizeIsEstimate: true };
}

/** A file of a draft, in the shape nodemailer attaches it. */
export interface DraftFile {
  filename: string | false;
  contentType: string;
  contentDisposition: 'attachment' | 'inline';
  /** What the HTML names in `cid:`; without it an inline image shows as a broken one. */
  cid?: string;
  content: Buffer;
}

/** Every part of a message that holds no other part. An attached message counts as one file. */
function leafParts(
  bodyStructure: unknown,
  depth = 0,
): (Record<string, unknown> & { part: string })[] {
  if (!bodyStructure || typeof bodyStructure !== 'object' || depth > MAX_MIME_DEPTH) return [];
  const bs = bodyStructure as Record<string, unknown>;
  if (mimeTypeOf(bs).startsWith('multipart/')) {
    return ((bs.childNodes ?? []) as unknown[]).flatMap((child) => leafParts(child, depth + 1));
  }
  // imapflow gives the only part of a message no number; RFC 3501 calls it 1.
  return [{ ...bs, part: typeof bs.part === 'string' && bs.part ? bs.part : '1' }];
}

function extractAttachments(bodyStructure: unknown): AttachmentMeta[] {
  return listAttachmentParts(bodyStructure).map(attachmentMeta);
}

/** A file name not yet used in this directory; compared without case for case-insensitive disks. */
function uniqueFilename(name: string, used: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  // eslint-disable-next-line no-plusplus
  for (let n = 2; used.has(candidate.toLowerCase()); n++) {
    candidate = `${stem}-${n}${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export interface TextMimeParts {
  plain?: string;
  html?: string;
}

interface TextMimeLeaf {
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
function findTextMimeLeaves(bodyStructure: unknown, partPath = '', depth = 0): TextMimeLeaves {
  const embedded: EmbeddedMessage[] = [];
  const own = collectTextMimeLeaves(bodyStructure, partPath, depth, embedded);
  if (own.plain || own.html) return own;
  // Never plain from one message and html from another: the first embedded message with text wins.
  return embedded.reduce<TextMimeLeaves>((found, { part, body, depth: at }) => {
    if (found.plain || found.html) return found;
    const mime = mimeTypeOf(body);
    if (mime.startsWith('multipart/')) return findTextMimeLeaves(body, part, at + 1);
    if (!mime.startsWith('text/')) return found;
    const { plain, html } = findTextMimeLeaves(body, part, at + 1);
    return { plain: wholeMessageLeaf(part, plain), html: wholeMessageLeaf(part, html) };
  }, {});
}

/**
 * Walk ImapFlow bodyStructure and return the first non-attachment text/plain and text/html leaf
 * part numbers. A message/rfc822 part is read only when the message has no text of its own, and
 * one that is an attachment is never read.
 */
export function findTextMimeParts(bodyStructure: unknown): TextMimeParts {
  const { plain, html } = findTextMimeLeaves(bodyStructure);
  return { plain: plain?.part, html: html?.part };
}

interface DownloadedPart {
  /** At most the ceiling the caller set. */
  content: Buffer;
  /** The part went on past the ceiling; `content` is its first bytes only. */
  truncated: boolean;
}

/**
 * Content of one MIME part with its transfer encoding (base64, quoted-printable) removed, read up
 * to `maxBytes`. imapflow is asked for one byte more, so it stops fetching chunks once the part is
 * known to be over; the read itself stops there too, for a stream that goes on regardless.
 */
async function downloadPart(
  client: ImapFlow,
  uid: string,
  part: string,
  maxBytes: number,
): Promise<DownloadedPart | undefined> {
  const downloaded = await client.download(uid, part, { uid: true, maxBytes: maxBytes + 1 });
  if (!downloaded?.content) return undefined;
  const stream = downloaded.content;
  const chunks: Buffer[] = [];
  let received = 0;
  // eslint-disable-next-line no-restricted-syntax
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += bytes.length;
    chunks.push(bytes);
    // Leaving a for await loop early destroys the stream, so the server is read no further.
    if (received > maxBytes) {
      return { content: Buffer.concat(chunks).subarray(0, maxBytes), truncated: true };
    }
  }
  return { content: Buffer.concat(chunks), truncated: false };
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
function messageBody(message: Buffer): Buffer | undefined {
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
function decodeLeafText(octets: Buffer, leaf: TextMimeLeaf): string {
  const { encoding, parameters } = leaf.node;
  return decodePartPrefix(
    octets,
    typeof encoding === 'string' ? encoding : undefined,
    (parameters as Record<string, string> | undefined)?.charset,
  );
}

/**
 * Bytes of a text part get_email, get_thread and the arrival hooks read. The HTML conversion
 * stops at MAX_HTML_INPUT_CHARS characters; UTF-8 takes at most 4 bytes for one, so the text
 * that conversion would use always fits, and the cut there stays the one a reader sees.
 */
export const TEXT_PART_MAX_BYTES = 4 * MAX_HTML_INPUT_CHARS;
export const TEXT_PART_TRUNCATED_NOTE = `\n\n… (text part cut at ${TEXT_PART_MAX_BYTES} bytes when downloaded)`;

/** The text of one leaf up to the ceiling, or undefined when the server sent nothing to read. */
async function readTextLeaf(
  client: ImapFlow,
  uid: number,
  leaf: TextMimeLeaf,
): Promise<{ text: string; cut: boolean } | undefined> {
  const { wholeMessage } = leaf;
  const downloaded = await downloadPart(
    client,
    String(uid),
    leaf.part,
    wholeMessage ? EMBEDDED_HEADERS_MAX_BYTES + TEXT_PART_MAX_BYTES : TEXT_PART_MAX_BYTES,
  );
  if (!downloaded) return undefined;
  const octets = wholeMessage ? messageBody(downloaded.content) : downloaded.content;
  if (!octets) return undefined;
  const kept = octets.subarray(0, TEXT_PART_MAX_BYTES);
  return {
    text: wholeMessage ? decodeLeafText(kept, leaf) : kept.toString('utf-8'),
    cut: downloaded.truncated || octets.length > TEXT_PART_MAX_BYTES,
  };
}

async function downloadMimePart(
  client: ImapFlow,
  uid: number,
  leaf: TextMimeLeaf,
): Promise<string | undefined> {
  try {
    const read = await readTextLeaf(client, uid, leaf);
    if (!read || looksLikeRawMime(read.text)) return undefined;
    return read.cut ? `${read.text}${TEXT_PART_TRUNCATED_NOTE}` : read.text;
  } catch {
    return undefined;
  }
}

/**
 * The text of one leaf for a mail that is about to be sent. What is missing here is missing from
 * the sent mail, and a sent draft is deleted, so a part that cannot be read in full is an error.
 */
async function downloadWholeMimePart(
  client: ImapFlow,
  uid: number,
  leaf: TextMimeLeaf,
): Promise<string> {
  const read = await readTextLeaf(client, uid, leaf);
  if (read && !read.cut) return read.text;
  // Some servers answer NIL for an empty part.
  if (!read && leaf.node.size === 0) return '';
  throw new Error(
    read
      ? `The text of email ${uid} is over ${TEXT_PART_MAX_BYTES} bytes and would be sent cut`
      : `The server returned no content for text part ${leaf.part} of email ${uid}`,
  );
}

/** What a draft holds besides the text parts that become the body of the sent mail. */
async function fetchDraftFiles(
  client: ImapFlow,
  uid: string,
  msg: FetchMessageObject,
  maxBytes: number,
): Promise<DraftFile[]> {
  const text = Object.values(findTextMimeParts(msg.bodyStructure));
  // An attached message can share its number with the text read out of it, and is still a file.
  const others = leafParts(msg.bodyStructure).filter(
    (bs) => !(text.includes(bs.part) && mimeTypeOf(bs).startsWith('text/')),
  );
  const files: DraftFile[] = [];
  let remaining = maxBytes;
  // eslint-disable-next-line no-restricted-syntax -- one download at a time per connection
  for (const bs of others) {
    const { filename, name } = partParameters(bs);
    // eslint-disable-next-line no-await-in-loop
    const read = await downloadPart(client, uid, bs.part, remaining);
    if (read?.truncated) {
      throw new Error(
        `Part ${bs.part} of draft ${uid} exceeds the ${maxBytes} byte attachment budget`,
      );
    }
    if (!read || (read.content.length === 0 && bs.size !== 0)) {
      throw new Error(`The server returned no content for part ${bs.part} of draft ${uid}`);
    }
    remaining -= read.content.length;
    files.push({
      filename: filename ?? name ?? false,
      contentType: mimeTypeOf(bs) || 'application/octet-stream',
      contentDisposition: bs.disposition === 'attachment' ? 'attachment' : 'inline',
      ...(typeof bs.id === 'string' && bs.id ? { cid: bs.id.replace(/^<|>$/g, '') } : {}),
      content: read.content,
    });
  }
  return files;
}

/** Default per-attachment limit for saveEmailAttachments. */
export const SAVED_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Download each part by number and write it under destDir. Two attachments may
 * share a filename, and each gets its own file instead of the first one written twice.
 */
async function writeAttachmentParts(
  client: ImapFlow,
  uid: string,
  parts: AttachmentPart[],
  destDir: string,
  maxBytes: number,
): Promise<SavedAttachment[]> {
  // Saved attachments are mail content: only their owner may list or read them.
  // The known parent (calendar-attachments) is tightened by the caller, never dirname(destDir).
  await assertOwnDirectory(destDir, 'calendar attachments directory');
  await ensurePrivateDir(destDir);
  await assertOwnDirectory(destDir, 'calendar attachments directory');
  await tightenFilesIn(destDir);
  const saved: SavedAttachment[] = [];
  const usedNames = new Set<string>();
  // eslint-disable-next-line no-restricted-syntax
  for (const meta of parts) {
    const name = uniqueFilename(sanitizeAttachmentFilename(meta.filename), usedNames);
    const localPath = join(destDir, name);
    try {
      // imapflow runs one command at a time per connection.
      const downloaded = meta.part
        ? // eslint-disable-next-line no-await-in-loop
          await downloadPart(client, uid, meta.part, maxBytes)
        : undefined;
      // A part whose bytes outgrow the cap its reported size passed is skipped, not cut.
      if (downloaded && !downloaded.truncated) {
        const { content } = downloaded;
        // eslint-disable-next-line no-await-in-loop
        await writePrivateFile(localPath, content);
        saved.push({
          filename: meta.filename,
          localPath,
          fileUrl: `file://${localPath}`,
          mimeType: meta.mimeType,
          size: content.length,
        });
      }
    } catch {
      // Best effort: an unreadable part or a failed write skips that attachment only.
    }
  }
  return saved;
}

/** get_thread fetches each message in full; a mailing-list thread can run to hundreds. */
export const MAX_THREAD_MESSAGES = 50;

/**
 * The sender chooses how many ids a References header names, and each costs three SEARCHes with
 * the mailbox locked. Twice the messages leaves room for parents the mailbox does not hold.
 */
export const MAX_THREAD_IDS = 2 * MAX_THREAD_MESSAGES;

const THREAD_HEADERS = ['Message-ID', 'References', 'In-Reply-To'];

/** Every Message-ID a fetched header block names, unfolding continuation lines first. */
function threadIdsInHeaders(headers: Buffer | undefined): string[] {
  if (!headers) return [];
  return headers
    .toString('utf-8')
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)
    .filter((line) => /^(message-id|references|in-reply-to):/i.test(line))
    .flatMap((line) => line.match(/<[^<>\s]+>/g) ?? []);
}

/* eslint-disable no-await-in-loop, no-restricted-syntax -- imapflow runs one command at a time */
/** UIDs whose Message-ID is id, or whose References or In-Reply-To names it. */
async function searchThreadHeaders(client: ImapFlow, id: string): Promise<number[]> {
  const uids: number[] = [];
  for (const header of THREAD_HEADERS) {
    try {
      const result = await client.search({ header: { [header]: id } }, { uid: true });
      if (Array.isArray(result)) uids.push(...result);
    } catch {
      // Header search may fail on some servers
    }
  }
  return uids;
}

/** Add every Message-ID the thread headers of these messages name to ids. */
async function collectThreadIds(client: ImapFlow, uids: number[], ids: Set<string>): Promise<void> {
  const rows = await client.fetchAll(
    uids.join(','),
    { uid: true, headers: THREAD_HEADERS },
    { uid: true },
  );
  for (const id of rows.flatMap((row) => threadIdsInHeaders(row.headers))) ids.add(id);
}

/**
 * UIDs of the thread around messageId. A reply may name only the message it
 * answers, in In-Reply-To, so the ids of every message found are searched in
 * turn until no new message turns up. `truncated` says that a cap ended the
 * search first, so the thread may have more messages.
 */
async function findThreadUids(
  client: ImapFlow,
  messageId: string,
): Promise<{ uids: number[]; truncated: boolean }> {
  const ids = new Set([messageId]);
  const searched = new Set<string>();
  const found = new Set<number>();
  const read = new Set<number>();
  let unread: number[] = [];
  do {
    for (const id of [...ids].filter((known) => !searched.has(known))) {
      if (found.size >= MAX_THREAD_MESSAGES || searched.size >= MAX_THREAD_IDS) break;
      searched.add(id);
      for (const uid of await searchThreadHeaders(client, id)) found.add(uid);
    }
    unread = [...found].filter((uid) => !read.has(uid));
    if (unread.length > 0 && found.size < MAX_THREAD_MESSAGES) {
      for (const uid of unread) read.add(uid);
      await collectThreadIds(client, unread, ids);
    }
  } while (unread.length > 0 && found.size < MAX_THREAD_MESSAGES);
  return {
    uids: [...found].slice(0, MAX_THREAD_MESSAGES),
    truncated: found.size >= MAX_THREAD_MESSAGES || searched.size < ids.size,
  };
}
/* eslint-enable no-await-in-loop, no-restricted-syntax */

export const FALLBACK_SOURCE_MAX_BYTES = 65_536;
export const FALLBACK_SOURCE_TRUNCATED_NOTE = `\n\n… (message source cut at ${FALLBACK_SOURCE_MAX_BYTES} bytes when downloaded)`;
const PREVIEW_MAX_CHARS = 200;
/**
 * Octets of a listed message's text part fetched for its preview. Dense text costs at most 12.5
 * octets a character, the quoted-printable worst case: up to 4 octets of UTF-8 written as 3-octet
 * escapes, and a 3-octet soft break per 72 such octets on 76-column lines. PREVIEW_MAX_CHARS
 * characters fit with room left for white space or markup ahead of the text; text that starts
 * past the cap gets no preview.
 */
const PREVIEW_PART_MAX_BYTES = 4096;
// In-Reply-To rides along because some servers (GreenMail among them) leave it out of ENVELOPE.
const MESSAGE_HEADER_FIELDS = ['references', 'in-reply-to', 'content-type'];

function parseHeaderBlock(headerBlock: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  unfolded.split(/\r?\n/).forEach((line) => {
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const value = line.slice(colonIdx + 1).trim();
      if (key) {
        headers[key] = headers[key] ? `${headers[key]} ${value}` : value;
      }
    }
  });
  return headers;
}

export function extractReferences(
  msg: Record<string, unknown>,
  parsedHeaders?: Record<string, string>,
): string[] | undefined {
  if (parsedHeaders?.references) {
    const refs = parsedHeaders.references.split(/\s+/).filter(Boolean);
    if (refs.length > 0) return refs;
  }

  if (msg.headers) {
    let rawHeaders = '';
    if (Buffer.isBuffer(msg.headers)) {
      rawHeaders = msg.headers.toString('utf-8');
    } else if (typeof msg.headers === 'string') {
      rawHeaders = msg.headers;
    }
    if (rawHeaders) {
      const hdrs = parseHeaderBlock(rawHeaders);
      if (hdrs.references) {
        const refs = hdrs.references.split(/\s+/).filter(Boolean);
        if (refs.length > 0) return refs;
      }
    }
  }

  if (msg.source && Buffer.isBuffer(msg.source)) {
    const src = msg.source.toString('utf-8');
    const headerEnd = src.indexOf('\r\n\r\n');
    const headerSlice = headerEnd >= 0 ? src.slice(0, headerEnd) : src;
    const hdrs = parseHeaderBlock(headerSlice);
    if (hdrs.references) {
      const refs = hdrs.references.split(/\s+/).filter(Boolean);
      if (refs.length > 0) return refs;
    }
  }

  return undefined;
}

function cleanPreviewCandidate(raw: string): string | undefined {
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
 * A message whose text is the body of an encapsulated message is fetched whole, headers
 * included, so its window starts with room for them. Part 2 of one message is not part 2 of
 * another then, so those are sections of their own.
 * The answers are read one message at a time, as imapflow's fetch() hands them over, so an
 * oversized answer is dropped before the next one arrives.
 */
async function fetchPreviews(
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

// A 10-digit UID plus separator fits 500 times in a command smaller than 8 KiB.
const INDEX_BATCH = 500;
const INDEX_LIMIT = 100_000;

interface MailIndex {
  mailbox: string;
  uidValidity: bigint;
  dates: Map<number, number>;
  attachments: Map<number, boolean>;
  last?: { matches: number[]; filter?: boolean; ordered: number[] };
}

// A UID can be reused after a folder reset. Only immutable facts survive between
// requests, scoped to the last selected mailbox on this account's connection.
const indexes = new WeakMap<ImapFlow, MailIndex>();

function mailIndex(client: ImapFlow, mailbox: string): MailIndex {
  const uidValidity = client.mailbox ? client.mailbox.uidValidity : 0n;
  const old = indexes.get(client);
  if (old?.mailbox === mailbox && old.uidValidity === uidValidity) return old;
  const index = {
    mailbox,
    uidValidity,
    dates: new Map<number, number>(),
    attachments: new Map<number, boolean>(),
  };
  indexes.delete(client);
  return index;
}

async function fetchIndexMetadata(
  client: ImapFlow,
  { dates, attachments }: MailIndex,
  missing: number[],
  { withAttachments }: { withAttachments: boolean },
): Promise<void> {
  for (let start = 0; start < missing.length; start += INDEX_BATCH) {
    const range = missing.slice(start, start + INDEX_BATCH).join(',');
    // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
    for await (const row of client.fetch(
      range,
      { uid: true, envelope: true, ...(withAttachments ? { bodyStructure: true } : {}) },
      { uid: true },
    )) {
      const date = row.envelope?.date;
      const time = date ? new Date(date).getTime() : Number.NaN;
      dates.set(row.uid, Number.isNaN(time) ? -Infinity : time);
      if (withAttachments) attachments.set(row.uid, hasAttachments(row.bodyStructure));
    }
  }
}

async function indexMatches(
  client: ImapFlow,
  index: MailIndex,
  matches: number[],
  filter?: boolean,
) {
  const { dates, attachments, last } = index;
  if (
    last &&
    last.filter === filter &&
    matches.length === last.matches.length &&
    matches.every((uid, i) => uid === last.matches[i])
  ) {
    return { ordered: last.ordered, incomplete: false };
  }

  function needsMetadata(uid: number) {
    return !dates.has(uid) || (filter !== undefined && !attachments.has(uid));
  }
  const missing = matches.filter(needsMetadata);
  if (dates.size + missing.length > INDEX_LIMIT) {
    // At capacity, a few arrivals would otherwise force a full refetch on the next page.
    // Drop the saved order before eviction in case the following FETCH fails.
    indexes.delete(client);
    if (matches.length <= INDEX_LIMIT) {
      const keep = new Set(matches);
      dates.forEach((_, uid) => {
        if (keep.has(uid)) return;
        dates.delete(uid);
        attachments.delete(uid);
      });
    }
  }
  // A larger date window on a later page can promote imported mail onto an
  // earlier page. Rank all matches before slicing, including very old UIDs.
  await fetchIndexMetadata(client, index, missing, { withAttachments: filter !== undefined });
  const incomplete = missing.some(needsMetadata);
  // IMAP SEARCH has no portable attachment criterion. Check BODYSTRUCTURE before paging.
  const ordered = matches.filter((uid) => filter === undefined || attachments.get(uid) === filter);
  const time = (uid: number) => dates.get(uid) ?? -Infinity;
  ordered.sort((a, b) => time(b) - time(a) || b - a);
  if (!incomplete && index.uidValidity && dates.size <= INDEX_LIMIT) {
    indexes.set(client, { ...index, last: { matches, filter, ordered } });
  }
  return { ordered, incomplete };
}

function messageToEmailMeta(msg: Record<string, unknown>, preview?: string): EmailMeta {
  const envelope = (msg.envelope ?? {}) as Record<string, unknown>;
  const flags = new Set((msg.flags ?? []) as string[]);

  // Extract non-system flags as labels (IMAP keywords)
  const labels = [...flags].filter((f) => !f.startsWith('\\'));

  return {
    id: String(msg.uid ?? msg.seq),
    subject: (envelope.subject as string) ?? '(no subject)',
    from: parseAddress((envelope.from as Record<string, string>[])?.[0]),
    to: parseAddresses(envelope.to as Record<string, string>[]),
    date: toIsoDate(envelope.date),
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    hasAttachments: hasAttachments(msg.bodyStructure),
    labels,
    preview,
    messageId: (envelope.messageId as string) ?? undefined,
  };
}

/**
 * The listed messages of one page. Their previews are fetched once the page FETCH has finished:
 * a command issued while a FETCH iterator is open never starts.
 */
async function fetchPage(client: ImapFlow, pageUids: number[]): Promise<EmailMeta[]> {
  const rows: FetchMessageObject[] = [];
  // eslint-disable-next-line no-restricted-syntax
  for await (const msg of client.fetch(
    pageUids.join(','),
    { uid: true, envelope: true, flags: true, bodyStructure: true },
    { uid: true },
  )) {
    rows.push(msg);
  }
  const previews = await fetchPreviews(client, rows);
  return rows.map((row) => {
    const raw = row as unknown as Record<string, unknown>;
    return messageToEmailMeta(raw, previews.get(row.uid));
  });
}

async function pageMatches(
  client: ImapFlow,
  mailbox: string,
  search: Record<string, unknown>,
  {
    page = 1,
    pageSize = 20,
    hasAttachment,
  }: { page?: number; pageSize?: number; hasAttachment?: boolean },
): Promise<PaginatedResult<EmailMeta>> {
  const { uids, truncated } = await searchUids(client, search);
  const index = mailIndex(client, mailbox);
  const { ordered, incomplete } = await indexMatches(client, index, uids, hasAttachment);
  const start = (page - 1) * pageSize;
  const ids = ordered.slice(start, start + pageSize);
  const items = ids.length ? await fetchPage(client, ids) : [];
  // UID FETCH can return rows in mailbox order. Preserve the tie-break and
  // undated positions even when rendering supplies a fallback date.
  const positions = new Map(ids.map((uid, rank) => [String(uid), rank]));
  items.sort((a, b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity));
  return {
    items,
    total: ordered.length,
    page,
    pageSize,
    hasMore: start + pageSize < ordered.length,
    truncated: truncated || incomplete || items.length !== ids.length,
  };
}

interface EmailReadOptions {
  /** Fail when the text cannot be read in full, instead of returning what there is of it. */
  wholeText?: boolean;
  expectedUidValidity?: string;
}

async function fetchMessage(
  client: ImapFlow,
  uid: string,
  mailbox: string,
): Promise<FetchMessageObject> {
  const msg = await client.fetchOne(
    uid,
    { uid: true, envelope: true, flags: true, bodyStructure: true, headers: MESSAGE_HEADER_FIELDS },
    { uid: true },
  );
  if (!msg) throw new Error(`Email ${uid} not found in ${mailbox}`);
  return msg;
}

async function fallbackSource(client: ImapFlow, uid: number, wholeText: boolean) {
  try {
    const message = await client.fetchOne(
      String(uid),
      { uid: true, source: { start: 0, maxLength: FALLBACK_SOURCE_MAX_BYTES } },
      { uid: true },
    );
    // A refused FETCH resolves false. Sending this draft as empty would lose its text.
    if (!message || !Buffer.isBuffer(message.source)) {
      throw new Error(`The server returned no source for email ${uid}`);
    }
    return message.source;
  } catch (error) {
    if (wholeText) throw error;
    return undefined;
  }
}

function sourceBody(
  source: Buffer,
  uid: number,
  headers: Record<string, string>,
  { wholeText, partial, needBody }: { wholeText: boolean; partial: boolean; needBody: boolean },
): Pick<Email, 'headers' | 'bodyText' | 'bodyHtml'> {
  // A server can ignore a partial FETCH and send the full message up to the literal cap.
  const cut = partial && source.length > FALLBACK_SOURCE_MAX_BYTES;
  const raw = (cut ? source.subarray(0, FALLBACK_SOURCE_MAX_BYTES) : source).toString('utf-8');
  const headerEnd = raw.indexOf('\r\n\r\n');
  if (headerEnd < 0) return { headers };
  const merged = { ...parseHeaderBlock(raw.slice(0, headerEnd)), ...headers };
  const contentType = (merged['content-type'] ?? '').toLowerCase();
  if (!needBody || contentType.includes('multipart/')) return { headers: merged };
  // A full window is all a server that honours the partial FETCH shows of a longer source.
  if (wholeText && source.length >= FALLBACK_SOURCE_MAX_BYTES) {
    throw new Error(
      `Email ${uid} is over ${FALLBACK_SOURCE_MAX_BYTES} bytes and its text could not be located, so it would be sent cut`,
    );
  }
  const body = `${raw.slice(headerEnd + 4)}${cut ? FALLBACK_SOURCE_TRUNCATED_NOTE : ''}`;
  return contentType.includes('text/html')
    ? { headers: merged, bodyHtml: body }
    : { headers: merged, bodyText: body };
}

async function messageToEmail(
  msg: Record<string, unknown>,
  client: ImapFlow,
  uid: number,
  { wholeText = false }: EmailReadOptions = {},
): Promise<Email> {
  const meta = messageToEmailMeta(msg);
  const envelope = (msg.envelope ?? {}) as Record<string, unknown>;

  const rawHeaders = Buffer.isBuffer(msg.headers) ? msg.headers.toString('utf-8') : msg.headers;
  const parsed = typeof rawHeaders === 'string' ? parseHeaderBlock(rawHeaders) : {};
  const parts = findTextMimeLeaves(msg.bodyStructure);
  const download = wholeText ? downloadWholeMimePart : downloadMimePart;
  const plain = parts.plain ? await download(client, uid, parts.plain) : undefined;
  const html = parts.html ? await download(client, uid, parts.html) : undefined;
  let source = Buffer.isBuffer(msg.source) ? msg.source : undefined;
  const partial = !source && !parts.plain && !parts.html;
  if (partial) source = await fallbackSource(client, uid, wholeText);
  const fallback = source
    ? sourceBody(source, uid, parsed, {
        wholeText,
        partial,
        needBody: plain === undefined && html === undefined,
      })
    : undefined;
  const headers = fallback?.headers ?? parsed;
  const bodyText = plain ?? fallback?.bodyText;
  const bodyHtml = html ?? fallback?.bodyHtml;

  return {
    ...meta,
    preview: bodyText ? cleanPreviewCandidate(bodyText) : undefined,
    cc: parseAddresses(envelope.cc as Record<string, string>[]),
    bcc: parseAddresses(envelope.bcc as Record<string, string>[]),
    replyTo: replyToOf(envelope, meta.from),
    bodyText,
    bodyHtml,
    messageId: (envelope.messageId as string) ?? '',
    inReplyTo: (envelope.inReplyTo as string | undefined) ?? headers['in-reply-to'],
    references: extractReferences(msg, headers),
    attachments: extractAttachments(msg.bodyStructure),
    headers,
  };
}

/**
 * `<YYYY-MM-DD>_<uid>.eml`. The day is taken in UTC: the process time zone
 * would otherwise give the same message a different name on another machine.
 */
export function emlFilename(internalDate: Date | string | undefined, uid: string): string {
  const date = internalDate instanceof Date ? internalDate : new Date(internalDate ?? Number.NaN);
  const day = Number.isNaN(date.getTime()) ? 'undated' : date.toISOString().slice(0, 10);
  return sanitizeAttachmentFilename(`${day}_${uid}.eml`);
}

// UID commands may succeed even if some of the requested messages never
// existed. Check membership under the mailbox lock and use COPYUID when sent.
async function applyBulk(
  client: ImapFlow,
  ids: number[],
  rejection: string,
  write: (range: string) => Promise<boolean | { uidMap?: Map<number, number> | undefined }>,
): Promise<BulkResult> {
  const total = ids.length;
  const errors: string[] = [];
  let succeeded = 0;
  try {
    const present = await fetchPresentUids(client, ids);
    const missing = ids.filter((id) => !present.has(id));
    if (missing.length) errors.push(`UIDs missing before write: ${missing.join(',')}`);
    const targets = ids.filter((id) => present.has(id));
    if (targets.length) {
      const result = await write(targets.join(','));
      if (!result) throw new Error(rejection);
      const mapped = typeof result === 'object' ? result.uidMap : undefined;
      const unconfirmed = mapped ? targets.filter((id) => !mapped.has(id)) : [];
      if (unconfirmed.length) errors.push(`Move unconfirmed for UIDs: ${unconfirmed.join(',')}`);
      succeeded = targets.length - unconfirmed.length;
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { total, succeeded, failed: total - succeeded, ...(errors.length ? { errors } : {}) };
}

function exportTooLarge(uid: string, size: number, maxSizeBytes: number): Error {
  return new Error(`Email ${uid} is ${size} bytes, over the ${maxSizeBytes}-byte limit`);
}

export const FLAG_ACTIONS = ['read', 'unread', 'flag', 'unflag'] as const;

export type FlagAction = (typeof FLAG_ACTIONS)[number];

const flagChange: Record<FlagAction, { flags: string[]; add: boolean }> = {
  read: { flags: ['\\Seen'], add: true },
  unread: { flags: ['\\Seen'], add: false },
  flag: { flags: ['\\Flagged'], add: true },
  unflag: { flags: ['\\Flagged'], add: false },
};

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export default class ImapService {
  private labelStrategies = new Map<string, LabelStrategy>();

  private labelStrategyPending = new Map<string, Promise<LabelStrategy>>();

  constructor(private connections: IConnectionManager) {}

  resolveAccountName(accountName?: string): string {
    if (typeof this.connections.resolveAccountName === 'function') {
      return this.connections.resolveAccountName(accountName);
    }
    return this.connections.getAccount(accountName ?? '').name;
  }

  private async getLabelStrategy(accountName: string): Promise<LabelStrategy> {
    const cached = this.labelStrategies.get(accountName);
    if (cached) return cached;

    // Deduplicate concurrent detection for the same account
    const pending = this.labelStrategyPending.get(accountName);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const client = await this.connections.getImapClient(accountName);
        const strategy = await detectLabelStrategy(client);
        this.labelStrategies.set(accountName, strategy);
        return strategy;
      } finally {
        // Only a success is cached; a failed detection is retried on the next call.
        this.labelStrategyPending.delete(accountName);
      }
    })();

    this.labelStrategyPending.set(accountName, promise);
    return promise;
  }

  // -------------------------------------------------------------------------
  // Mailboxes
  // -------------------------------------------------------------------------

  async listMailboxPaths(accountName: string): Promise<string[]> {
    const client = await this.connections.getImapClient(accountName);
    return (await client.list()).map((box) => box.path);
  }

  async listMailboxes(accountName: string): Promise<Mailbox[]> {
    const client = await this.connections.getImapClient(accountName);
    const mailboxes = await client.list();

    const statusResults = await Promise.allSettled(
      mailboxes.map(async (mb) => {
        const status = await client.status(mb.path, {
          messages: true,
          unseen: true,
        });
        return {
          name: mb.name,
          path: mb.path,
          specialUse: mb.specialUse ?? undefined,
          // imapflow resolves false when the server refuses STATUS for a folder it lists.
          totalMessages: status ? (status.messages ?? 0) : 0,
          unseenMessages: status ? (status.unseen ?? 0) : 0,
        };
      }),
    );

    return statusResults.map((result, idx) => {
      if (result.status === 'fulfilled') {
        return result.value;
      }
      // Fallback for folders that don't support STATUS (e.g. \Noselect)
      const mb = mailboxes[idx];
      return {
        name: mb.name,
        path: mb.path,
        specialUse: mb.specialUse ?? undefined,
        totalMessages: 0,
        unseenMessages: 0,
      };
    });
  }

  // -------------------------------------------------------------------------
  // List emails
  // -------------------------------------------------------------------------

  async listEmails(
    accountName: string,
    options: {
      mailbox?: string;
      page?: number;
      pageSize?: number;
      since?: string;
      before?: string;
      from?: string;
      subject?: string;
      seen?: boolean;
      flagged?: boolean;
      hasAttachment?: boolean;
      answered?: boolean;
    } = {},
  ): Promise<PaginatedResult<EmailMeta>> {
    const since = searchDate('since', options.since);
    const before = searchDate('before', options.before);
    const client = await this.connections.getImapClient(accountName);
    const mailbox = sanitizeMailboxName(options.mailbox ?? 'INBOX');

    const lock = await lockMailbox(client, mailbox);
    try {
      // Build search criteria
      const search: Record<string, unknown> = {};
      if (since) search.since = since;
      if (before) search.before = before;
      if (options.from) search.from = options.from;
      if (options.subject) search.subject = options.subject;
      if (options.seen !== undefined) search.seen = options.seen;
      if (options.flagged !== undefined) search.flagged = options.flagged;
      if (options.answered !== undefined) search.answered = options.answered;

      return await pageMatches(client, mailbox, search, options);
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Get single email
  // -------------------------------------------------------------------------

  async getEmail(
    accountName: string,
    emailId: string,
    mailbox = 'INBOX',
    options: EmailReadOptions = {},
  ): Promise<Email> {
    const uidText = parseMessageUid(emailId);
    const uid = Number(uidText);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    const lock = await lockMailbox(client, safeMailbox);
    try {
      checkUidValidity(client, options.expectedUidValidity);
      const msg = await fetchMessage(client, uidText, safeMailbox);
      return await messageToEmail(msg as unknown as Record<string, unknown>, client, uid, options);
    } finally {
      lock.release();
    }
  }

  async getEmails(accountName: string, emailIds: string[], mailbox = 'INBOX'): Promise<Email[]> {
    const uidList = emailIds.map((id) => parseMessageUid(id));
    if (uidList.length === 0) return [];
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    const lock = await lockMailbox(client, safeMailbox);
    try {
      // messageToEmail downloads body parts, and a command issued while a FETCH iterator is open
      // never starts, so the rows are collected first.
      const rows = await client.fetchAll(
        uidList.join(','),
        {
          uid: true,
          envelope: true,
          flags: true,
          bodyStructure: true,
          headers: MESSAGE_HEADER_FIELDS,
        },
        { uid: true },
      );
      const emails: Email[] = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const msg of rows) {
        const raw = msg as unknown as Record<string, unknown>;
        // eslint-disable-next-line no-await-in-loop
        emails.push(await messageToEmail(raw, client, raw.uid as number));
      }
      return emails;
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Get email flags (lightweight — no body fetch, no \Seen change)
  // -------------------------------------------------------------------------

  async getEmailFlags(
    accountName: string,
    emailId: string,
    mailbox = 'INBOX',
  ): Promise<{
    seen: boolean;
    flagged: boolean;
    answered: boolean;
    labels: string[];
    subject: string;
    from: string;
    date: string;
  }> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    const lock = await lockMailbox(client, safeMailbox);
    try {
      const msg = await client.fetchOne(
        uidText,
        { uid: true, envelope: true, flags: true },
        { uid: true },
      );

      if (!msg) {
        throw new Error(`Email ${emailId} not found in ${mailbox}`);
      }

      const raw = msg as unknown as Record<string, unknown>;
      const flags = new Set((raw.flags ?? []) as string[]);
      const labels = [...flags].filter((f) => !f.startsWith('\\'));
      const envelope = (raw.envelope ?? {}) as Record<string, unknown>;
      const fromEntry = (envelope.from as Record<string, string>[] | undefined)?.[0];
      let from = '';
      if (fromEntry) {
        from = fromEntry.name
          ? `${fromEntry.name} <${fromEntry.address}>`
          : (fromEntry.address ?? '');
      }

      return {
        seen: flags.has('\\Seen'),
        flagged: flags.has('\\Flagged'),
        answered: flags.has('\\Answered'),
        labels,
        subject: (envelope.subject as string) ?? '(no subject)',
        from,
        date: envelope.date ? toIsoDate(envelope.date) : '',
      };
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Search emails
  // -------------------------------------------------------------------------

  async searchEmails(
    accountName: string,
    query: string,
    options: {
      mailbox?: string;
      page?: number;
      pageSize?: number;
      to?: string;
      hasAttachment?: boolean;
      largerThan?: number;
      smallerThan?: number;
      answered?: boolean;
      since?: string;
      before?: string;
    } = {},
  ): Promise<PaginatedResult<EmailMeta>> {
    const since = searchDate('since', options.since);
    const before = searchDate('before', options.before);
    const client = await this.connections.getImapClient(accountName);
    const mailbox = sanitizeMailboxName(options.mailbox ?? 'INBOX');
    const sanitizedQuery = query ? sanitizeSearchQuery(query) : '';

    const lock = await lockMailbox(client, mailbox);
    try {
      // Build search criteria — base query OR across subject/from/body
      const baseCriteria: Record<string, unknown> = sanitizedQuery
        ? { or: [{ subject: sanitizedQuery }, { from: sanitizedQuery }, { body: sanitizedQuery }] }
        : {};

      // Build additional filters as AND conditions
      const andConditions: Record<string, unknown>[] = [baseCriteria];

      if (options.to) {
        andConditions.push({ to: options.to });
      }
      if (options.largerThan !== undefined) {
        andConditions.push({ larger: searchSize('larger', options.largerThan) });
      }
      if (options.smallerThan !== undefined) {
        andConditions.push({ smaller: searchSize('smaller', options.smallerThan) });
      }
      if (options.answered === true) {
        andConditions.push({ answered: true });
      } else if (options.answered === false) {
        andConditions.push({ answered: false });
      }
      if (since) andConditions.push({ since });
      if (before) andConditions.push({ before });

      // Use the combined criteria or just the base
      const searchCriteria =
        andConditions.length === 1 ? baseCriteria : Object.assign({}, ...andConditions);

      return await pageMatches(client, mailbox, searchCriteria, options);
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Labels
  // -------------------------------------------------------------------------

  async listLabels(accountName: string): Promise<LabelInfo[]> {
    const strategy = await this.getLabelStrategy(accountName);
    const client = await this.connections.getImapClient(accountName);
    return strategy.listLabels(client);
  }

  async addLabel(
    accountName: string,
    emailId: string,
    mailbox: string,
    label: string,
    expectedUidValidity?: string,
  ): Promise<void> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const cleanLabel = validateLabelName(label);
    const strategy = await this.getLabelStrategy(accountName);
    const client = await this.connections.getImapClient(accountName);
    await strategy.addLabel(client, uidText, safeMailbox, cleanLabel, expectedUidValidity);
  }

  async removeLabel(
    accountName: string,
    emailId: string,
    mailbox: string,
    label: string,
  ): Promise<void> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const cleanLabel = validateLabelName(label);
    const strategy = await this.getLabelStrategy(accountName);
    const client = await this.connections.getImapClient(accountName);
    await strategy.removeLabel(client, uidText, safeMailbox, cleanLabel);
  }

  async createLabel(accountName: string, name: string): Promise<void> {
    const cleanName = validateLabelName(name);
    const strategy = await this.getLabelStrategy(accountName);
    const client = await this.connections.getImapClient(accountName);
    await strategy.createLabel(client, cleanName);
  }

  async deleteLabel(accountName: string, name: string): Promise<void> {
    const cleanName = validateLabelName(name);
    const strategy = await this.getLabelStrategy(accountName);
    const client = await this.connections.getImapClient(accountName);
    await strategy.deleteLabel(client, cleanName);
  }

  // -------------------------------------------------------------------------
  // Virtual-folder detection
  // -------------------------------------------------------------------------

  private static readonly VIRTUAL_SPECIAL_USE = new Set(['\\All', '\\Flagged']);

  private static async assertRealMailbox(client: ImapFlow, mailboxPath: string): Promise<void> {
    const mailboxes = await client.list();
    const mb = mailboxes.find((m) => m.path === mailboxPath);
    if (!mb) return; // unknown — let the server reject if invalid
    const virtualFlag = [...ImapService.VIRTUAL_SPECIAL_USE].find(
      (f) => mb.specialUse === f || mb.flags?.has(f),
    );
    if (virtualFlag) {
      throw new Error(
        `"${mailboxPath}" is a virtual folder (${virtualFlag}). ` +
          'Use find_email_folder to locate the real folder first.',
      );
    }
  }

  // -------------------------------------------------------------------------
  // Find real folder for an email
  // -------------------------------------------------------------------------

  async findEmailFolder(
    accountName: string,
    emailId: string,
    sourceMailbox: string,
  ): Promise<{ folders: { path: string; emailIds: string[] }[]; messageId?: string }> {
    const uidText = parseMessageUid(emailId);
    const safeSource = sanitizeMailboxName(sourceMailbox);
    const client = await this.connections.getImapClient(accountName);

    // 1. Fetch Message-ID from the source mailbox
    let messageId: string | undefined;
    const srcLock = await lockMailbox(client, safeSource);
    try {
      const msg = await client.fetchOne(uidText, { headers: true }, { uid: true });
      // biome-ignore lint/complexity/useOptionalChain: optional chain breaks TS type narrowing for union with false
      if (msg && msg.headers && Buffer.isBuffer(msg.headers)) {
        const headerText = msg.headers.toString('utf-8');
        const match = /^message-id:\s*(.+)$/im.exec(headerText);
        if (match) {
          messageId = match[1].trim();
        }
      }
    } finally {
      srcLock.release();
    }

    if (!messageId) {
      throw new Error('Could not retrieve Message-ID for this email.');
    }

    // 2. List all real mailboxes (exclude virtual and non-selectable)
    const allMailboxes = await client.list();
    const realMailboxes = allMailboxes.filter((mb) => {
      if (!mb.listed) return false;
      if (mb.flags?.has('\\Noselect')) return false;
      const isVirtual = [...ImapService.VIRTUAL_SPECIAL_USE].some(
        (f) => mb.specialUse === f || mb.flags?.has(f),
      );
      if (isVirtual) return false;
      return true;
    });

    // 3. Search each real mailbox for the Message-ID (sequential — each needs its own lock)
    const folders: { path: string; emailIds: string[] }[] = [];
    const searchMailbox = async (mbPath: string): Promise<void> => {
      try {
        const lock = await lockMailbox(client, mbPath);
        try {
          const results = await client.search(
            { header: { 'message-id': messageId } },
            { uid: true },
          );
          if (results && Array.isArray(results) && results.length > 0) {
            // A UID counts within one mailbox, so the caller's ID may name another message here.
            folders.push({ path: mbPath, emailIds: results.map(String) });
          }
        } finally {
          lock.release();
        }
      } catch {
        // Skip folders that can't be selected or searched (e.g. \Noselect, INBOX on some providers)
      }
    };
    // eslint-disable-next-line no-restricted-syntax
    for (const mb of realMailboxes) {
      // eslint-disable-next-line no-await-in-loop
      await searchMailbox(mb.path);
    }

    return { folders, messageId };
  }

  // -------------------------------------------------------------------------
  // Move / Delete
  // -------------------------------------------------------------------------

  async moveEmail(
    accountName: string,
    emailId: string,
    sourceMailbox: string,
    destinationMailbox: string,
    expectedUidValidity?: string,
  ): Promise<void> {
    const uidText = parseMessageUid(emailId);
    const safeSource = sanitizeMailboxName(sourceMailbox);
    const safeDest = sanitizeMailboxName(destinationMailbox);
    const client = await this.connections.getImapClient(accountName);
    await ImapService.assertRealMailbox(client, safeSource);
    const lock = await lockMailbox(client, safeSource);
    try {
      checkUidValidity(client, expectedUidValidity);
      requireSelectiveRemoval(client, 'move');
      await requireMessage(client, uidText, safeSource);
      const ok = await client.messageMove(uidText, safeDest, { uid: true });
      if (!ok) {
        throw new Error(`IMAP server rejected the move from "${safeSource}" to "${safeDest}".`);
      }
    } finally {
      lock.release();
    }
  }

  async deleteEmail(
    accountName: string,
    emailId: string,
    mailbox = 'INBOX',
    permanent = false,
  ): Promise<void> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    if (permanent) {
      const lock = await lockMailbox(client, safeMailbox);
      try {
        requireSelectiveRemoval(client, 'delete');
        await requireMessage(client, uidText, safeMailbox);
        const ok = await client.messageDelete(uidText, { uid: true });
        if (!ok) {
          throw new Error('IMAP server rejected the delete operation.');
        }
      } finally {
        lock.release();
      }
    } else {
      await ImapService.assertRealMailbox(client, safeMailbox);
      const mailboxes = await client.list();
      const trash = mailboxes.find((mb) => mb.specialUse === '\\Trash');
      const trashPath = trash?.path ?? 'Trash';

      const lock = await lockMailbox(client, safeMailbox);
      try {
        requireSelectiveRemoval(client, 'move');
        await requireMessage(client, uidText, safeMailbox);
        const ok = await client.messageMove(uidText, trashPath, { uid: true });
        if (!ok) {
          throw new Error('IMAP server rejected the move to Trash.');
        }
      } finally {
        lock.release();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Flag management
  // -------------------------------------------------------------------------

  async setFlags(
    accountName: string,
    emailId: string,
    mailbox: string,
    action: FlagAction,
    expectedUidValidity?: string,
  ): Promise<void> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const { flags, add } = flagChange[action];
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox);
    try {
      checkUidValidity(client, expectedUidValidity);
      await requireMessage(client, uidText, safeMailbox);
      let ok: boolean;
      if (add) {
        ok = await client.messageFlagsAdd(uidText, flags, { uid: true });
      } else {
        ok = await client.messageFlagsRemove(uidText, flags, { uid: true });
      }
      if (!ok) {
        throw new Error(`IMAP server rejected the ${action} flag operation.`);
      }
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Bulk operations
  // -------------------------------------------------------------------------

  async bulkSetFlags(
    accountName: string,
    ids: number[],
    mailbox: string,
    action: 'mark_read' | 'mark_unread' | 'flag' | 'unflag',
  ): Promise<BulkResult> {
    const targets = bulkUidSet(ids);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox);
    try {
      const key = {
        mark_read: 'read',
        mark_unread: 'unread',
        flag: 'flag',
        unflag: 'unflag',
      } as const;
      const { flags, add } = flagChange[key[action]];
      return await applyBulk(
        client,
        targets,
        'IMAP server rejected the flag operation.',
        async (range) => {
          if (add) return client.messageFlagsAdd(range, flags, { uid: true });
          return client.messageFlagsRemove(range, flags, { uid: true });
        },
      );
    } finally {
      lock.release();
    }
  }

  async bulkMove(
    accountName: string,
    ids: number[],
    mailbox: string,
    destination: string,
  ): Promise<BulkResult> {
    const targets = bulkUidSet(ids);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const safeDest = sanitizeMailboxName(destination);
    const client = await this.connections.getImapClient(accountName);
    await ImapService.assertRealMailbox(client, safeMailbox);
    const lock = await lockMailbox(client, safeMailbox);
    try {
      requireSelectiveRemoval(client, 'move');
      return await applyBulk(
        client,
        targets,
        'IMAP server rejected the move operation.',
        async (range) => client.messageMove(range, safeDest, { uid: true }),
      );
    } finally {
      lock.release();
    }
  }

  async bulkDelete(
    accountName: string,
    ids: number[],
    mailbox: string,
    permanent = false,
  ): Promise<BulkResult> {
    const targets = bulkUidSet(ids);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    if (permanent) {
      const lock = await lockMailbox(client, safeMailbox);
      try {
        requireSelectiveRemoval(client, 'delete');
        return await applyBulk(
          client,
          targets,
          'IMAP server rejected the delete operation.',
          async (range) => client.messageDelete(range, { uid: true }),
        );
      } finally {
        lock.release();
      }
    }

    await ImapService.assertRealMailbox(client, safeMailbox);
    const mailboxes = await client.list();
    const trash = mailboxes.find((mb) => mb.specialUse === '\\Trash')?.path ?? 'Trash';
    const lock = await lockMailbox(client, safeMailbox);
    try {
      requireSelectiveRemoval(client, 'move');
      return await applyBulk(
        client,
        targets,
        'IMAP server rejected the move to Trash.',
        async (range) => client.messageMove(range, trash, { uid: true }),
      );
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Draft management
  // -------------------------------------------------------------------------

  async saveDraft(
    accountName: string,
    options: {
      to: string[];
      subject: string;
      body: string;
      cc?: string[];
      bcc?: string[];
      html?: boolean;
      inReplyTo?: string;
      attachments?: OutgoingAttachment[];
    },
  ): Promise<{ id: number; mailbox: string }> {
    const nodemailerAttachments = await resolveOutgoingAttachments(options.attachments);

    const client = await this.connections.getImapClient(accountName);
    const account = this.connections.getAccount(accountName);

    const mailboxes = await client.list();
    const drafts = mailboxes.find((mb) => mb.specialUse === '\\Drafts');
    const draftsPath = drafts?.path ?? 'Drafts';
    await createMissingMailbox(client, draftsPath, mailboxes);

    const draft = {
      from: account.fullName ? `"${account.fullName}" <${account.email}>` : account.email,
      to: options.to.join(', '),
      cc: options.cc?.join(', '),
      bcc: options.bcc?.join(', '),
      subject: options.subject,
      inReplyTo: options.inReplyTo,
      attachments: nodemailerAttachments,
      disableFileAccess: true,
      disableUrlAccess: true,
      ...(options.html ? { html: options.body } : { text: options.body }),
    };
    // send_draft reads the recipients back from the stored draft, so a dropped Bcc is never sent.
    const rawMessage = await compileRfc822(draft, { keepBcc: true });

    const appendResult = await client.append(draftsPath, rawMessage, ['\\Draft', '\\Seen']);

    return {
      id: (appendResult as unknown as { uid?: number }).uid ?? 0,
      mailbox: draftsPath,
    };
  }

  /**
   * Best-effort APPEND of a sent message to the \\Sent mailbox.
   */
  async appendSentMessage(accountName: string, raw: Buffer): Promise<void> {
    const client = await this.connections.getImapClient(accountName);
    let sentPath = this.connections.getAccount(accountName).sentMailbox;
    if (!sentPath) {
      const mailboxes = await client.list();
      sentPath = mailboxes.find((mb) => mb.specialUse === '\\Sent')?.path ?? 'Sent';
      await createMissingMailbox(client, sentPath, mailboxes);
    }
    await client.append(sentPath, raw, ['\\Seen']);
  }

  async getEmailSecurity(
    accountName: string,
    emailId: string,
    mailbox = 'INBOX',
  ): Promise<ReturnType<typeof parseSenderAuth> & { uid: string; mailbox: string }> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox, { readOnly: true });
    try {
      const msg = await client.fetchOne(
        uidText,
        { uid: true, envelope: true, headers: true },
        { uid: true },
      );
      if (!msg) {
        throw new Error(`Email ${emailId} not found in ${mailbox}`);
      }
      const raw = msg as unknown as Record<string, unknown>;
      const headerBuf = raw.headers;
      const headerText = Buffer.isBuffer(headerBuf)
        ? headerBuf.toString('utf-8')
        : String(headerBuf ?? '');
      return { ...parseSenderAuth(headerText), uid: uidText, mailbox: safeMailbox };
    } finally {
      lock.release();
    }
  }

  // The classifier needs both authentication headers and MIME structure. Keep the
  // same read-only selection through the optional body download.
  async getArrivalData(
    accountName: string,
    emailId: string,
    mailbox: string,
    { includeBody, expectedUidValidity }: { includeBody: boolean; expectedUidValidity?: string },
  ): Promise<{
    security: ReturnType<typeof parseSenderAuth>;
    bodyText: string;
    attachmentNames: { filename: string; mime: string }[];
  }> {
    const uid = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox, { readOnly: true });
    try {
      checkUidValidity(client, expectedUidValidity);
      const msg = await client.fetchOne(
        uid,
        { uid: true, headers: true, bodyStructure: true },
        { uid: true },
      );
      if (!msg) throw new Error(`Email ${emailId} not found in ${mailbox}`);
      const security = parseSenderAuth(String(msg.headers ?? ''));
      const attachmentNames = extractAttachments(msg.bodyStructure).map(
        ({ filename, mimeType }) => ({
          filename,
          mime: mimeType,
        }),
      );
      let bodyText = '';
      if (includeBody) {
        const { plain, html } = findTextMimeLeaves(msg.bodyStructure);
        bodyText = preferRicherPlain(
          plain ? await downloadMimePart(client, Number(uid), plain) : undefined,
          html ? await downloadMimePart(client, Number(uid), html) : undefined,
        );
      }
      return { security, attachmentNames, bodyText };
    } finally {
      lock.release();
    }
  }

  /**
   * Fetch a draft message for sending.
   * Returns the parsed draft with recipients and content, and everything else in it as files:
   * the draft is deleted once it is sent, so a part left out here would be lost.
   */
  async fetchDraft(
    accountName: string,
    emailId: number,
    mailbox?: string,
    maxFileBytes = SAVED_ATTACHMENT_MAX_BYTES,
  ): Promise<{
    email: Email;
    mailbox: string;
    files: DraftFile[];
    uidValidity?: string;
  }> {
    const uidText = parseMessageUid(String(emailId));
    const requestedMailbox = mailbox === undefined ? undefined : sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    // Find drafts folder if not specified
    let draftsPath = requestedMailbox;
    if (!draftsPath) {
      const mailboxes = await client.list();
      const draftsFolder = mailboxes.find((mb) => mb.specialUse === '\\Drafts');
      draftsPath = draftsFolder?.path ?? 'Drafts';
    }

    // A second selection could bind the UID to a different draft between the text and file reads.
    const lock = await lockMailbox(client, draftsPath, { readOnly: true });
    try {
      const uidValidity = client.mailbox ? client.mailbox.uidValidity?.toString() : undefined;
      const msg = await fetchMessage(client, uidText, draftsPath);
      const email = await messageToEmail(
        msg as unknown as Record<string, unknown>,
        client,
        emailId,
        { wholeText: true },
      );
      const files = await fetchDraftFiles(client, uidText, msg, maxFileBytes);
      return { email, mailbox: draftsPath, files, uidValidity };
    } finally {
      lock.release();
    }
  }

  /** Delete a draft after it has been sent. */
  async deleteDraft(
    accountName: string,
    emailId: number,
    mailbox: string,
    expectedUidValidity?: string,
  ): Promise<void> {
    const uidText = parseMessageUid(String(emailId));
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox);
    try {
      checkUidValidity(client, expectedUidValidity);
      requireSelectiveRemoval(client, 'delete');
      await requireMessage(client, uidText, safeMailbox);
      if (!(await client.messageDelete(uidText, { uid: true }))) {
        throw new Error('IMAP draft deletion was not confirmed.');
      }
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Mailbox (folder) CRUD
  // -------------------------------------------------------------------------

  async createMailbox(accountName: string, folderPath: string): Promise<void> {
    const safePath = sanitizeMailboxName(folderPath);
    const client = await this.connections.getImapClient(accountName);
    await client.mailboxCreate(safePath);
  }

  async renameMailbox(accountName: string, folderPath: string, newPath: string): Promise<void> {
    const safePath = sanitizeMailboxName(folderPath);
    const safeNewPath = sanitizeMailboxName(newPath);
    const client = await this.connections.getImapClient(accountName);
    await assertMailboxRemovable(client, safePath, 'rename');
    await client.mailboxRename(safePath, safeNewPath);
  }

  async deleteMailbox(accountName: string, folderPath: string): Promise<void> {
    const safePath = sanitizeMailboxName(folderPath);
    const client = await this.connections.getImapClient(accountName);
    await assertMailboxRemovable(client, safePath, 'delete');
    await client.mailboxDelete(safePath);
  }

  // -------------------------------------------------------------------------
  // Attachment download
  // -------------------------------------------------------------------------

  async downloadAttachment(
    accountName: string,
    emailId: string,
    mailbox: string,
    filename: string,
    maxSizeBytes = 5 * 1024 * 1024,
  ): Promise<{
    filename: string;
    mimeType: string;
    size: number;
    contentBase64: string;
  }> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    const lock = await lockMailbox(client, safeMailbox);
    try {
      // Fetch bodyStructure to find the MIME part
      const msg = await client.fetchOne(uidText, { uid: true, bodyStructure: true }, { uid: true });

      if (!msg) {
        throw new Error(`Email ${emailId} not found in ${mailbox}`);
      }

      // Names come from the sender's BODYSTRUCTURE and may carry newlines and instructions, so an
      // error, which is otherwise the tool's own sentence, fences every name it repeats.
      const name = delimitUntrusted(filename);
      const attachments = listAttachmentParts(msg.bodyStructure);
      const matches = attachments.filter((a) => a.filename === filename);
      if (matches.length === 0) {
        const available = attachments.map((a) => a.filename).join(', ');
        throw new Error(
          `Attachment ${name} not found. Available: ${available ? delimitUntrusted(available) : 'none'}`,
        );
      }
      if (matches.length > 1) {
        throw new Error(
          `Attachment name ${name} matches ${matches.length} attachments in email ${uidText} (MIME parts ${matches.map((a) => a.part).join(', ')}); refusing to guess which one to return.`,
        );
      }
      const [attachment] = matches;
      const { encodedSize } = attachment;
      const limitMb = Math.round(maxSizeBytes / 1024 / 1024);

      // Without a size the cap below would compare nothing and let any part through.
      if (encodedSize === undefined) {
        throw new Error(
          `Attachment ${name} reports no valid size in the message structure; refusing to download it against the ${limitMb}MB limit`,
        );
      }

      // The encoded size, not the decoded estimate: the inline cap bounds the base64 response.
      if (encodedSize > maxSizeBytes) {
        // Leads with the size get_email showed, so a "~3.7MB" file refused at 5MB reads as one story.
        const shown = attachmentMeta(attachment);
        const encoded = `${formatSize(encodedSize)} encoded`;
        const size = shown.sizeIsEstimate ? `~${formatSize(shown.size)} (${encoded})` : encoded;
        throw new Error(`Attachment ${name} is ${size}, exceeds ${limitMb}MB limit`);
      }

      if (!attachment.part) {
        throw new Error(`Could not locate MIME part for ${name}`);
      }

      // The reported size is the server's claim. The bytes are returned base64-encoded, so the
      // cap also holds for that form: 7bit, 8bit and binary parts grow by a third in it. savePath
      // gets the same bound, since its bytes reach the tool as that base64 string too.
      const maxDecodedBytes = largestBase64Fit(maxSizeBytes);
      const downloaded = await downloadPart(client, uidText, attachment.part, maxDecodedBytes);
      if (!downloaded) {
        throw new Error(`Failed to download attachment ${name}`);
      }
      if (downloaded.truncated) {
        throw new Error(
          `Attachment ${name} is over ${maxDecodedBytes} bytes, so its base64 form exceeds the ${limitMb}MB limit`,
        );
      }
      const { content } = downloaded;

      return {
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: content.length,
        contentBase64: content.toString('base64'),
      };
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Raw RFC 822 export
  // -------------------------------------------------------------------------

  /**
   * Return the message octets exactly as the server stores them (BODY.PEEK[]).
   * The readOnly lock opens the mailbox with EXAMINE, so a server that ignores
   * PEEK still cannot set \\Seen or change any other flag.
   */
  async exportEmail(
    accountName: string,
    emailId: string,
    mailbox: string,
    maxSizeBytes: number,
  ): Promise<{
    filename: string;
    mimeType: string;
    size: number;
    source: Buffer;
  }> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    const lock = await lockMailbox(client, safeMailbox, { readOnly: true });
    try {
      const meta = await client.fetchOne(
        uidText,
        { uid: true, size: true, internalDate: true },
        { uid: true },
      );
      if (!meta) {
        throw new Error(`Email ${emailId} not found in ${mailbox}`);
      }
      // Checked before the source fetch so an oversized message is never transferred.
      if (typeof meta.size === 'number' && meta.size > maxSizeBytes) {
        throw exportTooLarge(uidText, meta.size, maxSizeBytes);
      }

      const msg = await client.fetchOne(uidText, { uid: true, source: true }, { uid: true });
      if (!msg || !Buffer.isBuffer(msg.source)) {
        throw new Error(`Could not fetch the source of email ${emailId} in ${mailbox}`);
      }
      // RFC822.SIZE is the server's claim; the octets it sent are what would be written.
      if (msg.source.length > maxSizeBytes) {
        throw exportTooLarge(uidText, msg.source.length, maxSizeBytes);
      }

      return {
        filename: emlFilename(meta.internalDate, uidText),
        mimeType: 'message/rfc822',
        size: msg.source.length,
        source: msg.source,
      };
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Save all email attachments to a local directory
  // -------------------------------------------------------------------------

  /**
   * Download and save all non-ICS attachments from an email to a local directory.
   * Returns metadata including the saved file paths and file:// URLs.
   *
   * Callers must prepare a trusted, owner-only parent for destDir. Only the
   * destination itself belongs to this operation, so a custom parent keeps its mode.
   *
   * Attachments with no valid reported size, an encoded size over maxSizeBytes, or more
   * downloaded bytes than maxSizeBytes are skipped.
   *
   * destDir is made owner-only, its parent is not touched. The caller must have made the parent
   * owner-only first (prepareCalendarAttachmentDir does): while others can write to the parent,
   * they can swap destDir for a symlink before it is checked.
   */
  async saveEmailAttachments(
    accountName: string,
    emailId: string,
    mailbox: string,
    destDir: string,
    {
      maxSizeBytes = SAVED_ATTACHMENT_MAX_BYTES,
      expectedUidValidity,
    }: { maxSizeBytes?: number; expectedUidValidity?: string } = {},
  ): Promise<SavedAttachment[]> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox);
    try {
      checkUidValidity(client, expectedUidValidity);
      const msg = await client.fetchOne(uidText, { uid: true, bodyStructure: true }, { uid: true });
      if (!msg) return [];
      // biome-ignore format: line too long; eslint implicit-arrow-linebreak prevents multi-line implicit return
      const parts = listAttachmentParts(msg.bodyStructure).filter((a) => a.encodedSize !== undefined && a.encodedSize <= maxSizeBytes && !a.mimeType.includes('calendar') && !a.filename.toLowerCase().endsWith('.ics'));
      if (parts.length === 0) return [];
      return await writeAttachmentParts(client, uidText, parts, destDir, maxSizeBytes);
    } finally {
      lock.release();
    }
  }

  /**
   * Reconstruct an email thread by following References / In-Reply-To chains.
   * Searches by Message-ID header for each reference and returns messages in
   * chronological order. Caps at MAX_THREAD_MESSAGES messages and MAX_THREAD_IDS
   * ids looked up; `truncated` says one of them was reached.
   */
  async getThread(
    accountName: string,
    messageId: string,
    mailbox = 'INBOX',
  ): Promise<{
    threadId: string;
    messages: Email[];
    participants: EmailAddress[];
    messageCount: number;
    truncated: boolean;
  }> {
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox);
    try {
      const { uids: uidList, truncated } = await findThreadUids(client, messageId);
      if (uidList.length === 0) {
        return {
          threadId: messageId,
          messages: [],
          participants: [],
          messageCount: 0,
          truncated,
        };
      }

      // Fetch full content for all thread messages
      const range = uidList.join(',');
      const messages: Email[] = [];

      // imapflow runs one command at a time and a FETCH stays in flight until
      // its loop ends, so the body downloads in messageToEmail must start after it.
      const rows = await client.fetchAll(
        range,
        {
          uid: true,
          envelope: true,
          flags: true,
          bodyStructure: true,
          headers: MESSAGE_HEADER_FIELDS,
        },
        { uid: true },
      );
      // eslint-disable-next-line no-restricted-syntax
      for (const msg of rows) {
        const raw = msg as unknown as Record<string, unknown>;
        // eslint-disable-next-line no-await-in-loop
        messages.push(await messageToEmail(raw, client, raw.uid as number));
      }

      // Sort chronologically
      messages.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

      // Extract unique participants
      const participantMap = new Map<string, EmailAddress>();
      messages.forEach((email) => {
        const addParticipant = (addr: EmailAddress) => {
          const key = addr.address.toLowerCase();
          if (!participantMap.has(key)) {
            participantMap.set(key, addr);
          }
        };
        addParticipant(email.from);
        email.to.forEach(addParticipant);
        email.cc?.forEach(addParticipant);
      });

      return {
        threadId: messageId,
        messages,
        participants: Array.from(participantMap.values()),
        messageCount: messages.length,
        truncated,
      };
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Contact extraction
  // -------------------------------------------------------------------------

  async extractContacts(
    accountName: string,
    options: { mailbox?: string; limit?: number } = {},
  ): Promise<{ contacts: Contact[]; truncated: boolean }> {
    const mailbox = sanitizeMailboxName(options.mailbox ?? 'INBOX');
    const client = await this.connections.getImapClient(accountName);
    const limit = Math.min(options.limit ?? 100, 500);

    const lock = await lockMailbox(client, mailbox);
    try {
      // Search for all messages, take the latest N
      const { uids, truncated } = await searchUids(client, { all: true });

      if (uids.length === 0) return { contacts: [], truncated };

      uids.sort((a, b) => b - a);
      const targetUids = uids.slice(0, limit);
      const range = targetUids.join(',');

      const contactMap = new Map<
        string,
        { name?: string; email: string; frequency: number; lastSeen: Date }
      >();

      // eslint-disable-next-line no-restricted-syntax
      for await (const msg of client.fetch(range, { uid: true, envelope: true }, { uid: true })) {
        const envelope = ((msg as unknown as Record<string, unknown>).envelope ?? {}) as Record<
          string,
          unknown
        >;
        const date = new Date(toIsoDate(envelope.date));

        const addressLists = [
          envelope.from as { name?: string; address?: string }[] | undefined,
          envelope.to as { name?: string; address?: string }[] | undefined,
          envelope.cc as { name?: string; address?: string }[] | undefined,
        ];

        addressLists.forEach((addrs) => {
          (addrs ?? []).forEach((addr) => {
            if (!addr.address) return;
            const key = addr.address.toLowerCase();
            const existing = contactMap.get(key);
            if (existing) {
              existing.frequency += 1;
              if (date > existing.lastSeen) {
                existing.lastSeen = date;
                if (addr.name) existing.name = addr.name;
              }
            } else {
              contactMap.set(key, {
                name: addr.name ?? undefined,
                email: addr.address,
                frequency: 1,
                lastSeen: date,
              });
            }
          });
        });
      }

      // Sort by frequency descending
      const contacts: Contact[] = Array.from(contactMap.values())
        .sort((a, b) => b.frequency - a.frequency)
        .map((c) => ({
          name: c.name,
          email: c.email,
          frequency: c.frequency,
          lastSeen: c.lastSeen.toISOString(),
        }));

      return { contacts, truncated };
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Email analytics
  // -------------------------------------------------------------------------

  async getEmailStats(
    accountName: string,
    mailbox: string,
    period: 'day' | 'week' | 'month',
  ): Promise<EmailStats> {
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);

    const now = new Date();
    const since = new Date(now);
    if (period === 'day') since.setDate(since.getDate() - 1);
    else if (period === 'week') since.setDate(since.getDate() - 7);
    else since.setMonth(since.getMonth() - 1);

    const lock = await lockMailbox(client, safeMailbox);
    try {
      // Date-range search
      const { uids, truncated } = await searchUids(client, { since });

      if (uids.length === 0) {
        return {
          period,
          dateRange: {
            from: since.toISOString().split('T')[0],
            to: now.toISOString().split('T')[0],
          },
          totalReceived: 0,
          unreadCount: 0,
          flaggedCount: 0,
          topSenders: [],
          dailyVolume: [],
          hasAttachmentsCount: 0,
          avgPerDay: 0,
          ...(truncated ? { truncated: true } : {}),
        };
      }

      const range = uids.join(',');
      const senderMap = new Map<string, { email: string; name?: string; count: number }>();
      const dailyMap = new Map<string, number>();
      let unread = 0;
      let flagged = 0;
      let withAttachments = 0;

      // eslint-disable-next-line no-restricted-syntax
      for await (const msg of client.fetch(
        range,
        {
          uid: true,
          envelope: true,
          flags: true,
          bodyStructure: true,
        },
        { uid: true },
      )) {
        const envelope = ((msg as unknown as Record<string, unknown>).envelope ?? {}) as Record<
          string,
          unknown
        >;
        const flags = ((msg as unknown as Record<string, unknown>).flags ??
          new Set()) as Set<string>;
        const { bodyStructure } = msg as unknown as Record<string, unknown>;

        // Count flags
        if (!flags.has('\\Seen')) unread += 1;
        if (flags.has('\\Flagged')) flagged += 1;
        if (hasAttachments(bodyStructure)) withAttachments += 1;

        // Track sender
        const fromList = (envelope.from ?? []) as {
          name?: string;
          address?: string;
        }[];
        if (fromList.length > 0 && fromList[0].address) {
          const key = fromList[0].address.toLowerCase();
          const existing = senderMap.get(key);
          if (existing) {
            existing.count += 1;
          } else {
            senderMap.set(key, {
              email: fromList[0].address,
              name: fromList[0].name,
              count: 1,
            });
          }
        }

        // Track daily volume
        const dayKey = toIsoDate(envelope.date).split('T')[0];
        dailyMap.set(dayKey, (dailyMap.get(dayKey) ?? 0) + 1);
      }

      const topSenders: SenderStat[] = Array.from(senderMap.values())
        .sort((a, b) => b.count - a.count)
        .slice(0, 10);

      const dailyVolume: DailyVolume[] = Array.from(dailyMap.entries())
        .map(([date, count]) => ({ date, count }))
        .sort((a, b) => a.date.localeCompare(b.date));

      const days = Math.max(1, dailyVolume.length);

      return {
        period,
        dateRange: {
          from: since.toISOString().split('T')[0],
          to: now.toISOString().split('T')[0],
        },
        totalReceived: uids.length,
        unreadCount: unread,
        flaggedCount: flagged,
        topSenders,
        dailyVolume,
        hasAttachmentsCount: withAttachments,
        avgPerDay: Math.round((uids.length / days) * 10) / 10,
        ...(truncated ? { truncated: true } : {}),
      };
    } finally {
      lock.release();
    }
  }

  // -------------------------------------------------------------------------
  // Quota
  // -------------------------------------------------------------------------

  async getQuota(accountName: string): Promise<QuotaInfo | null> {
    const client = await this.connections.getImapClient(accountName);
    try {
      const quota = await client.getQuota('INBOX');
      const storage = quota ? quota.storage : undefined;
      if (!storage?.limit) return null;

      const usedMb = Math.round((storage.usage ?? 0) / 1024 / 1024);
      const totalMb = Math.round(storage.limit / 1024 / 1024);
      return {
        usedMb,
        totalMb,
        percentage: totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0,
      };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Capabilities
  // -------------------------------------------------------------------------

  async getCapabilities(accountName: string): Promise<string[]> {
    const client = await this.connections.getImapClient(accountName);
    // imapflow maps each capability name to true, or to a number such as APPENDLIMIT's.
    return [...client.capabilities.keys()];
  }

  // -------------------------------------------------------------------------
  // Calendar part extraction
  // -------------------------------------------------------------------------

  /* eslint-disable no-await-in-loop, no-restricted-syntax -- Sequential IMAP fetch required */
  async getCalendarParts(
    accountName: string,
    mailbox: string,
    emailId: string,
    expectedUidValidity?: string,
  ): Promise<string[]> {
    const uidText = parseMessageUid(emailId);
    const safeMailbox = sanitizeMailboxName(mailbox);
    const client = await this.connections.getImapClient(accountName);
    const lock = await lockMailbox(client, safeMailbox);

    try {
      checkUidValidity(client, expectedUidValidity);
      const icsContents: string[] = [];

      const msg = await client.fetchOne(uidText, { uid: true, bodyStructure: true }, { uid: true });
      if (!msg) return icsContents;

      // imapflow runs one command at a time, so each part is downloaded only
      // after the structure fetch has finished. A part fetched inside an open
      // FETCH loop never starts.
      for (const partId of this.findCalendarParts(msg.bodyStructure)) {
        const downloaded = await downloadPart(client, uidText, partId, TEXT_PART_MAX_BYTES);
        // A calendar cut short does not parse; the message's other calendar parts still count.
        if (downloaded && !downloaded.truncated) {
          icsContents.push(downloaded.content.toString('utf-8'));
        }
      }

      return icsContents;
    } finally {
      lock.release();
    }
  }
  /* eslint-enable no-await-in-loop, no-restricted-syntax */

  /**
   * Recursively find body parts with text/calendar content type.
   */
  private findCalendarParts(structure: unknown, prefix = '', depth = 0): string[] {
    if (!structure || typeof structure !== 'object' || depth > MAX_MIME_DEPTH) return [];
    const s = structure as Record<string, unknown>;
    const parts: string[] = [];

    const disposition = (s.disposition as string | undefined)?.toLowerCase() ?? '';
    const params = partParameters(s);
    const isIcsAttachment =
      disposition === 'attachment' &&
      (params.filename ?? params.name ?? '').toLowerCase().endsWith('.ics');

    // imapflow reports the type as "text/calendar" with no subtype field.
    if (mimeTypeOf(s) === 'text/calendar' || isIcsAttachment) {
      // A single-part message has no part number from imapflow; its body is part 1.
      parts.push((s.part as string | undefined) ?? (prefix || '1'));
    }

    // Recurse into child nodes
    if (Array.isArray(s.childNodes)) {
      s.childNodes.forEach((child: unknown, i: number) => {
        const childPrefix = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
        parts.push(...this.findCalendarParts(child, childPrefix, depth + 1));
      });
    }

    return parts;
  }
}
