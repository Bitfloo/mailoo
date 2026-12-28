import type { ImapFlow } from 'imapflow';

export class ImapWriteRefused extends Error {}

export function checkUidValidity(client: ImapFlow, expected?: string): void {
  if (
    expected !== undefined &&
    (!client.mailbox || String(client.mailbox.uidValidity) !== expected)
  ) {
    throw new ImapWriteRefused(
      'UIDVALIDITY changed or is unavailable. Refresh the mailbox before acting.',
    );
  }
}

// A UID command can return OK after another client moved the message away.
// Read only UIDs under the same mailbox lock as the write.
export async function fetchPresentUids(
  client: ImapFlow,
  ids: readonly number[],
): Promise<Set<number>> {
  const read = async () => {
    const rows = await client.fetchAll(ids.join(','), { uid: true }, { uid: true });
    return new Set(rows.map(({ uid }) => uid));
  };
  const { mailbox } = client;
  const epoch = mailbox ? mailbox.uidValidity?.toString() : undefined;
  const next = mailbox ? mailbox.uidNext : undefined;
  const present = await read();
  // The IDLE connection can announce mail before this connection learns of it.
  // Refresh only for new UIDs, and never retry a write.
  if (epoch && next && ids.some((id) => id >= next && !present.has(id))) {
    await client.noop();
    checkUidValidity(client, epoch);
    return read();
  }
  return present;
}

export async function requireMessage(
  client: ImapFlow,
  uidText: string,
  mailbox: string,
): Promise<void> {
  const uid = Number(uidText);
  const present = await fetchPresentUids(client, [uid]);
  if (!present.has(uid)) throw new ImapWriteRefused(`Email ${uidText} not found in ${mailbox}`);
}

// imapflow emulates MOVE with COPY + DELETE. Its DELETE falls back to
// folder-wide EXPUNGE without UIDPLUS, including another client's deletions.
export function requireSelectiveRemoval(client: ImapFlow, operation: 'move' | 'delete'): void {
  const { capabilities } = client;
  if (capabilities.has('UIDPLUS') || (operation === 'move' && capabilities.has('MOVE'))) return;
  if (
    client.enabled?.has('IMAP4REV2') ||
    (capabilities.has('IMAP4rev2') && !capabilities.has('IMAP4rev1'))
  ) {
    return;
  }
  throw new ImapWriteRefused(
    `Cannot safely ${operation} without UIDPLUS${operation === 'move' ? ' or MOVE' : ''}. No messages changed.`,
  );
}
