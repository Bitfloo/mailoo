import { parser } from 'imapflow/lib/handler/imap-handler';
import { parseBodystructure } from 'imapflow/lib/tools';

/** A MIME tree to write as the BODYSTRUCTURE a server sends. */
export type MimeSpec =
  | { type: `multipart/${string}`; parts: MimeSpec[]; disposition?: 'inline' | 'attachment' }
  | { type: 'message/rfc822'; body: MimeSpec; disposition?: 'inline' | 'attachment' }
  | {
      type: string;
      encoding?: string;
      charset?: string;
      disposition?: 'inline' | 'attachment';
    };

function quoted(text: string): string {
  return `"${text.toUpperCase()}"`;
}

function dispositionOf(spec: MimeSpec): string {
  return spec.disposition ? `(${quoted(spec.disposition)} NIL)` : 'NIL';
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
  const charset = 'charset' in spec && spec.charset ? `("CHARSET" "${spec.charset}")` : 'NIL';
  const head = `${quoted(type ?? '')} ${quoted(subtype ?? '')} ${charset} NIL NIL ${encoding} ${SIZE}`;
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
