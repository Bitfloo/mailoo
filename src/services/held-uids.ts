import type { ImapFlow } from 'imapflow';

/**
 * Those of the UIDs the open mailbox does not hold. A server answers OK to a change of a UID that
 * is gone, so without this a message moved by another client reads as moved or deleted here.
 */
export async function missingUids(client: ImapFlow, uids: number[]): Promise<number[]> {
  const search = async () => {
    const held = await client.search({ uid: uids.join(',') }, { uid: true });
    // A refused SEARCH says nothing about the messages: the change itself then decides.
    return Array.isArray(held) ? uids.filter((uid) => !held.includes(uid)) : [];
  };
  const missing = await search();
  if (missing.length === 0) return missing;
  // The watcher reports a new message from its own connection. This one may not have heard of it
  // yet, and NOOP is where a server tells.
  await client.noop();
  return search();
}

export async function assertHeld(
  client: ImapFlow,
  uidText: string,
  mailbox: string,
): Promise<void> {
  const missing = await missingUids(client, [Number(uidText)]);
  if (missing.length > 0) throw new Error(`Email ${uidText} not found in ${mailbox}`);
}
