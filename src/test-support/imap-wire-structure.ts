import { parser } from 'imapflow/lib/handler/imap-handler';
import { parseBodystructure } from 'imapflow/lib/tools';

/** Disposition and Content-Type name fields a BODYSTRUCTURE may carry. */
interface MimeDisposition {
  disposition?: 'inline' | 'attachment';
  /** Content-Disposition filename parameter. */
  filename?: string;
  /** Content-Type name parameter. */
  name?: string;
}

/** A MIME tree to write as the BODYSTRUCTURE a server sends. */
export type MimeSpec =
  | ({ type: `multipart/${string}`; parts: MimeSpec[] } & MimeDisposition)
  | ({ type: 'message/rfc822'; body: MimeSpec } & MimeDisposition)
  | ({
      type: string;
      encoding?: string;
      charset?: string;
    } & MimeDisposition);

export const text = (encoding = '7bit', charset = 'utf-8'): MimeSpec => ({
  type: 'text/plain',
  encoding,
  charset,
});
export const html: MimeSpec = { type: 'text/html', charset: 'utf-8' };
export const image: MimeSpec = { type: 'image/png', disposition: 'inline' };
export const mixed = (...parts: MimeSpec[]): MimeSpec => ({ type: 'multipart/mixed', parts });
export const alternative = (...parts: MimeSpec[]): MimeSpec => ({
  type: 'multipart/alternative',
  parts,
});
export const message = (
  body: MimeSpec,
  disposition?: 'inline' | 'attachment',
  labels: { filename?: string; name?: string } = {},
): MimeSpec => ({
  type: 'message/rfc822',
  body,
  disposition,
  ...labels,
});

function quoted(value: string): string {
  return `"${value.toUpperCase()}"`;
}

/** body-fld-dsp: `(disposition (filename))`, or NIL when the part has none. */
function dispositionOf(spec: MimeSpec): string {
  if (!spec.disposition) return 'NIL';
  const params = spec.filename ? `("FILENAME" "${spec.filename}")` : 'NIL';
  return `(${quoted(spec.disposition)} ${params})`;
}

/** body-fld-params: charset and name, or NIL when the part has neither. */
function bodyParameters(spec: MimeSpec): string {
  const params: string[] = [];
  if ('charset' in spec && spec.charset) params.push(`"CHARSET" "${spec.charset}"`);
  if (spec.name) params.push(`"NAME" "${spec.name}"`);
  return params.length > 0 ? `(${params.join(' ')})` : 'NIL';
}

const SIZE = 42;
const LINES = 1;
const ENVELOPE = '("Tue, 1 Dec 2026 10:00:00 +0100" "inner" NIL NIL NIL NIL NIL NIL NIL NIL)';

/** The BODYSTRUCTURE of RFC 3501 section 7.4.2 for `spec`. */
export function wireBodystructure(spec: MimeSpec): string {
  if ('parts' in spec) {
    const subtype = spec.type.split('/')[1] ?? '';
    return `(${spec.parts.map(wireBodystructure).join('')} ${quoted(subtype)} NIL ${dispositionOf(spec)} NIL)`;
  }
  const [type, subtype] = spec.type.split('/');
  const encoding = quoted('encoding' in spec && spec.encoding ? spec.encoding : '7bit');
  const head = `${quoted(type ?? '')} ${quoted(subtype ?? '')} ${bodyParameters(spec)} NIL NIL ${encoding} ${SIZE}`;
  const tail = `NIL ${dispositionOf(spec)} NIL`;
  if ('body' in spec) {
    return `(${head} ${ENVELOPE} ${wireBodystructure(spec.body)} ${LINES} ${tail})`;
  }
  return type === 'text' ? `(${head} ${LINES} ${tail})` : `(${head} ${tail})`;
}

/** The tree imapflow's own parser makes of `spec` as a server would send it. */
export async function parsedBodystructure(spec: MimeSpec): Promise<object> {
  const response = await parser(
    Buffer.from(`* 1 FETCH (BODYSTRUCTURE ${wireBodystructure(spec)})`),
  );
  const fetchItems = response.attributes?.find((attribute) => Array.isArray(attribute));
  const entry = Array.isArray(fetchItems) ? fetchItems[1] : undefined;
  if (!Array.isArray(entry)) throw new Error('imapflow parsed no BODYSTRUCTURE');
  return parseBodystructure(entry);
}
