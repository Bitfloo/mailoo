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
