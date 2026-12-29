/**
 * One-shot calendar processing state.
 *
 * Tracks which emails have already been auto-processed for calendar/reminder
 * creation via the hook system. Once an email is marked as processed, the
 * auto-trigger is suppressed — the user must explicitly instruct the AI to
 * create further events or reminders for that email.
 *
 * Manual tool calls (add_to_calendar, create_reminder) always work regardless
 * of this state — it only gates the automatic hook trigger.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { CALENDAR_STATE_FILE } from '../config/xdg.js';
import writeFileAtomic from './atomic-write.js';
import { acquireClaim, releaseClaim, startClaimRenewal } from './file-claim.js';
import { errnoCode } from './fs-errors.js';
import { mailboxIdentity } from './mailbox-identity.js';
import ensurePrivateDir from './private-dir.js';

export const CALENDAR_LOCK_FILE = `${CALENDAR_STATE_FILE}.lock`;

/** A holder reads and rewrites one small file, so a lock this old has no live holder. */
export const CALENDAR_LOCK_STALE_MS = 10_000;
const CALENDAR_LOCK_RENEW_MS = CALENDAR_LOCK_STALE_MS / 5;

const LOCK_RETRY_MS = 50;
const LOCK_RETRIES = 20;

export type CalendarAction = 'event' | 'reminder' | 'both' | 'skipped';

export interface ProcessedEntry {
  processedAt: string;
  action: CalendarAction;
  title?: string;
}

interface StateFile {
  processedEmails: Record<string, ProcessedEntry & { uidValidity?: string }>;
}

interface MailIdentity {
  uidValidity?: string;
  messageId?: string;
}

/**
 * IMAP numbers messages per folder, so the folder is part of the key. INBOX keeps the key
 * that earlier versions wrote, or their entries would be missed and their events added again.
 */
function stateKey(accountName: string, emailId: string, mailbox: string): string {
  const key = `${accountName.replace(/\s+/g, '_')}__${emailId}`;
  return mailboxIdentity(mailbox) === 'INBOX' ? key : `${key}__${mailbox}`;
}

/**
 * A rule can move the email into another watched folder, where it arrives as new mail with
 * another UID. Its Message-ID stays the same; the angle brackets keep it apart from a UID.
 */
export function messageKey(accountName: string, messageId: string): string {
  return stateKey(accountName, `<${messageId.replace(/^<|>$/g, '')}>`, 'INBOX');
}

async function readState(): Promise<StateFile> {
  let raw: string;
  try {
    raw = await fs.readFile(CALENDAR_STATE_FILE, 'utf8');
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { processedEmails: {} };
    throw err;
  }
  try {
    return JSON.parse(raw) as StateFile;
  } catch {
    // Reading it as empty would let the hooks add every calendar event again.
    throw new Error(
      `${path.basename(CALENDAR_STATE_FILE)} in the Mailoo state directory is not valid JSON. ` +
        'Fix or remove it to resume automatic calendar processing.',
    );
  }
}

async function writeState(state: StateFile): Promise<void> {
  await ensurePrivateDir(path.dirname(CALENDAR_STATE_FILE));
  await writeFileAtomic(CALENDAR_STATE_FILE, JSON.stringify(state, null, 2));
}

async function acquireStateLock(retries: number): Promise<string> {
  const token = await acquireClaim(CALENDAR_LOCK_FILE, CALENDAR_LOCK_STALE_MS);
  if (token !== undefined) return token;
  if (retries <= 0) {
    throw new Error('Calendar state is busy in another Mailoo process. Try again shortly.');
  }
  await new Promise((resolve) => {
    setTimeout(resolve, LOCK_RETRY_MS);
  });
  return acquireStateLock(retries - 1);
}

/** Run fn while holding the state lock, so two processes cannot drop each other's entries. */
async function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  await ensurePrivateDir(path.dirname(CALENDAR_LOCK_FILE));
  const token = await acquireStateLock(LOCK_RETRIES);
  const stopRenewal = startClaimRenewal(CALENDAR_LOCK_FILE, token, CALENDAR_LOCK_RENEW_MS);
  try {
    return await fn();
  } finally {
    await stopRenewal();
    await releaseClaim(CALENDAR_LOCK_FILE, token);
  }
}

/** What the hook system stored for this email, or undefined when it has not processed it. */
export async function calendarProcessedEntry(
  accountName: string,
  emailId: string,
  mailbox = 'INBOX',
  { uidValidity, messageId }: MailIdentity = {},
): Promise<ProcessedEntry | undefined> {
  const { processedEmails } = await readState();
  const moved = messageId && processedEmails[messageKey(accountName, messageId)];
  if (moved) return moved;
  const entry = processedEmails[stateKey(accountName, emailId, mailbox)];
  // An old state file has no epoch. Preserve its one-shot decision until a reset is known.
  if (entry?.uidValidity && uidValidity && entry.uidValidity !== uidValidity) return undefined;
  return entry;
}

/** Returns true if this email has already been auto-processed by the hook system. */
export async function isCalendarProcessed(
  accountName: string,
  emailId: string,
  mailbox = 'INBOX',
  identity?: MailIdentity,
): Promise<boolean> {
  return (await calendarProcessedEntry(accountName, emailId, mailbox, identity)) !== undefined;
}

/** Marks an email as processed so the hook auto-trigger won't fire again. */
export async function markCalendarProcessed(
  accountName: string,
  emailId: string,
  action: CalendarAction,
  title?: string,
  { mailbox = 'INBOX', uidValidity, messageId }: MailIdentity & { mailbox?: string } = {},
): Promise<void> {
  await withStateLock(async () => {
    const state = await readState();
    const entry = { processedAt: new Date().toISOString(), action, title, uidValidity };
    state.processedEmails[stateKey(accountName, emailId, mailbox)] = entry;
    if (messageId) state.processedEmails[messageKey(accountName, messageId)] = entry;
    await writeState(state);
  });
}
