/**
 * Where attachments saved for a calendar event land. The parent is tightened
 * before the per-message folder is used, so a group member cannot swap that
 * folder for a symlink and catch the write. Only this known parent is
 * tightened, never a guessed dirname of the destination.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { CALENDAR_ATTACHMENTS_DIR } from '../config/xdg.js';
import { mailboxIdentity } from './mailbox-identity.js';
import ensurePrivateDir, { assertOwnDirectory } from './private-dir.js';

export async function ensureAttachmentDirectory(dir: string): Promise<void> {
  const description = 'calendar attachments directory';
  await assertOwnDirectory(dir, description);
  await ensurePrivateDir(dir);
  await assertOwnDirectory(dir, description);
}

/**
 * A UID repeats across mailboxes. The mailbox goes in as a hash because its name can be longer
 * than a directory name may be, and replacing its unsafe characters would make two names equal.
 */
export function calendarAttachmentFolder(
  account: string,
  emailId: string,
  mailbox = 'INBOX',
): string {
  const folder = `${account}-${emailId}`.replace(/[^a-zA-Z0-9-_]/g, '_');
  const suffix =
    mailboxIdentity(mailbox) === 'INBOX'
      ? ''
      : `-${createHash('sha256').update(mailbox).digest('hex').slice(0, 8)}`;
  return path.join(CALENDAR_ATTACHMENTS_DIR, `${folder}${suffix}`);
}

/** Tightens `$XDG_DATA_HOME/mailoo/calendar-attachments`, then returns the per-message folder. */
export default async function prepareCalendarAttachmentDir(
  account: string,
  emailId: string,
  mailbox = 'INBOX',
): Promise<string> {
  await ensureAttachmentDirectory(CALENDAR_ATTACHMENTS_DIR);
  return calendarAttachmentFolder(account, emailId, mailbox);
}
