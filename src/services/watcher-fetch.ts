import type { ImapFlow } from 'imapflow';
import type { EmailMeta } from '../types/index.js';
import toIsoDate from '../utils/iso-date.js';
import MAX_MIME_DEPTH from '../utils/mime-depth.js';

const SYSTEM_FLAGS = new Set([
  '\\Seen',
  '\\Answered',
  '\\Flagged',
  '\\Deleted',
  '\\Draft',
  '\\Recent',
  '\\*',
]);

export interface WatcherFetchMessage {
  uid: number;
  flags?: Set<string>;
  envelope?: {
    subject?: string;
    from?: { name?: string; address?: string }[];
    to?: { name?: string; address?: string }[];
    /** imapflow keeps the header text when it cannot parse the Date header. */
    date?: Date | string;
    messageId?: string;
  };
  bodyStructure?: unknown;
}

function structureHasAttachments(bodyStructure: unknown, depth = 0): boolean {
  if (!bodyStructure || typeof bodyStructure !== 'object' || depth > MAX_MIME_DEPTH) return false;
  const bs = bodyStructure as { disposition?: string; childNodes?: unknown[] };
  if (bs.disposition === 'attachment') return true;
  return bs.childNodes?.some((child) => structureHasAttachments(child, depth + 1)) ?? false;
}

export function buildEmailMeta(msg: WatcherFetchMessage): EmailMeta {
  const flags = msg.flags ?? new Set<string>();
  const labels = [...flags].filter((f) => !SYSTEM_FLAGS.has(f));

  const envelope = msg.envelope ?? {};
  const from = envelope.from?.[0];
  const to = envelope.to ?? [];

  return {
    id: String(msg.uid),
    subject: envelope.subject ?? '(no subject)',
    from: { name: from?.name, address: from?.address ?? '' },
    to: to.map((a) => ({ name: a.name, address: a.address ?? '' })),
    date: toIsoDate(envelope.date),
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    hasAttachments: structureHasAttachments(msg.bodyStructure),
    labels,
    messageId: envelope.messageId,
  };
}

// Limit the metadata fetched ahead of hooks. Small notices take a single round trip.
export const FETCH_BATCH = 100;

export async function batchEnds(client: ImapFlow, after: number): Promise<number[]> {
  const uids: number[] = [];
  // UID gaps can be arbitrarily large after expunges. Split on actual messages.
  // eslint-disable-next-line no-restricted-syntax
  for await (const { uid } of client.fetch(`${after + 1}:*`, { uid: true }, { uid: true })) {
    if (uid > after) uids.push(uid);
  }
  uids.sort((a, b) => a - b);
  return uids.filter((_, i) => (i + 1) % FETCH_BATCH === 0 || i === uids.length - 1).reverse();
}

export async function fetchBatch(
  client: ImapFlow,
  after: number,
  end?: number,
): Promise<EmailMeta[]> {
  const range = `${after + 1}:${end ?? '*'}`;
  const emails: EmailMeta[] = [];
  // eslint-disable-next-line no-restricted-syntax -- drain the FETCH before releasing the lock
  for await (const msg of client.fetch(
    range,
    { uid: true, envelope: true, flags: true, bodyStructure: true },
    // Without the third argument imapflow uses sequence numbers, which diverge from UIDs after EXPUNGE.
    { uid: true },
  )) {
    // `N:*` also matches the newest message when no UID reaches N.
    if (msg.uid > after) emails.push(buildEmailMeta(msg));
  }
  return emails.sort((a, b) => Number(a.id) - Number(b.id));
}
