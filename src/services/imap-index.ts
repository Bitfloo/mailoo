import type { ImapFlow } from 'imapflow';
import { hasAttachments } from './imap-mime.js';

// A 10-digit UID plus separator fits 500 times in a command smaller than 8 KiB.
const INDEX_BATCH = 500;
export const INDEX_LIMIT = 100_000;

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

export default async function indexMatches(
  client: ImapFlow,
  mailbox: string,
  matches: number[],
  filter?: boolean,
): Promise<{ ordered: number[]; incomplete: boolean }> {
  const index = mailIndex(client, mailbox);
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
