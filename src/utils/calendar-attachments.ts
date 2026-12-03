/**
 * Where attachments saved for a calendar event land. The parent is tightened
 * before the per-message folder is used, so a group member cannot swap that
 * folder for a symlink and catch the write. Only this known parent is
 * tightened, never a guessed dirname of the destination.
 */

import path from 'node:path';

import { CALENDAR_ATTACHMENTS_DIR } from '../config/xdg.js';
import ensurePrivateDir from './private-dir.js';

export function calendarAttachmentFolder(account: string, emailId: string): string {
  return path.join(
    CALENDAR_ATTACHMENTS_DIR,
    `${account}-${emailId}`.replace(/[^a-zA-Z0-9-_]/g, '_'),
  );
}

/** Tightens `$XDG_DATA_HOME/mailoo/calendar-attachments`, then returns the per-message folder. */
export default async function prepareCalendarAttachmentDir(
  account: string,
  emailId: string,
): Promise<string> {
  await ensurePrivateDir(CALENDAR_ATTACHMENTS_DIR);
  return calendarAttachmentFolder(account, emailId);
}
