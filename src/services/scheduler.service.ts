/**
 * Scheduler service — JSON file-based email scheduling queue.
 *
 * Manages scheduled emails with a local file queue.
 * Source of truth is the JSON files in XDG state directory.
 */

import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import restrictStateDir from '../config/state-dir.js';
import { SCHEDULED_DIR } from '../config/xdg.js';
import audit from '../safety/audit.js';
import RateLimitError from '../safety/rate-limit-error.js';
import { parseMessageUid, recipientEmail, validateInputLength } from '../safety/validation.js';
import type { ScheduledEmail, SendResult } from '../types/index.js';
import writeFileAtomic from '../utils/atomic-write.js';
import { acquireClaim, errnoCode, releaseClaim, startClaimRenewal } from '../utils/file-claim.js';
import ensurePrivateDir, { assertOwnDirectory, tightenPrivateDir } from '../utils/private-dir.js';
import type ImapService from './imap.service.js';
import type SmtpService from './smtp.service.js';

/**
 * How often the server checks the queue. `scheduler install` takes the launchd
 * StartInterval and the crontab minute step from it.
 */
export const SCHEDULER_INTERVAL_MS = 60_000;

/** Max age (ms) of a queue claim before another check may send that email. */
export const STALE_LOCK_MS = 5 * 60 * 1000;

// Renew well inside the stale window so only a dead holder's claim goes stale.
const CLAIM_RENEW_MS = STALE_LOCK_MS / 5;

/** Beside `<id>.json`. Exclusive create (`wx`) is the only claim. */
export const SCHEDULE_CLAIM_SUFFIX = '.lock';

/** Send attempts before an entry is marked `failed`. */
export const MAX_ATTEMPTS = 3;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Local queue horizon. Longer delays belong in the mailbox, not on disk. */
export const MAX_SCHEDULE_AHEAD_MS = 366 * MS_PER_DAY;

/** Chosen cap, not a protocol limit. */
export const MAX_SCHEDULE_RECIPIENTS = 50;

/**
 * Chosen cap for Subject, In-Reply-To, and References, aligned with the
 * RFC 5322 §2.1.1 limit of 998 characters on a line. A folded header may be longer.
 */
export const MAX_HEADER_LINE_CHARS = 998;

/** Chosen cap. The body is stored in the queue file, so one message cannot fill the disk. */
export const MAX_SCHEDULE_BODY_CHARS = 5_000_000;

/** Chosen cap. Each schedule call and each tick reads every live queue file. */
export const MAX_PENDING_SCHEDULES = 100;

/** crypto.randomUUID() values. Anything else is not a safe filename. */
const SCHEDULE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Seconds may be omitted. An offset is required because the server's local zone is ambiguous. */
export const SEND_AT_FORMAT = 'ISO 8601 date-time with UTC offset, e.g. 2026-10-01T09:00:00+02:00';

const SEND_AT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function scheduleIdFromFilename(filename: string): string | undefined {
  if (!filename.endsWith('.json')) return undefined;
  const id = filename.slice(0, -'.json'.length);
  if (!SCHEDULE_ID_RE.test(id)) return undefined;
  return id;
}

function queueFile(dir: string, id: string): string {
  if (!SCHEDULE_ID_RE.test(id)) {
    throw new Error('Schedule id is not valid');
  }
  return path.resolve(dir, `${id}.json`);
}

function lockFile(dir: string, id: string): string {
  if (!SCHEDULE_ID_RE.test(id)) {
    throw new Error('Schedule id is not valid');
  }
  return path.resolve(dir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
}

/**
 * Exclusive right to send or cancel this id.
 * The in-process timer and `mailoo scheduler` can both read a pending file;
 * only the caller that creates the claim continues. While a claimed email is
 * being sent, that holder refreshes the claim's mtime every CLAIM_RENEW_MS,
 * so a claim older than STALE_LOCK_MS belongs to a dead holder.
 */
async function claimSchedule(
  dir: string,
  id: string,
  now = Date.now(),
): Promise<string | undefined> {
  return acquireClaim(lockFile(dir, id), STALE_LOCK_MS, now);
}

async function readQueueRecord(filePath: string): Promise<ScheduledEmail> {
  const info = await fs.lstat(filePath);
  const uid = process.getuid?.();
  if (!info.isFile() || (uid !== undefined && info.uid !== uid)) {
    throw new Error('The scheduled queue file is not a regular file owned by this user');
  }
  // Refuse a link swapped in after lstat, even in a queue that used to be writable by others.
  // eslint-disable-next-line no-bitwise -- open flags are a bitmask
  const flag = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
  return JSON.parse(await fs.readFile(filePath, { encoding: 'utf8', flag })) as ScheduledEmail;
}

async function readQueueRecordIfPresent(filePath: string): Promise<ScheduledEmail | undefined> {
  try {
    return await readQueueRecord(filePath);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

/** SMTP accepted it and the sent record was written; only the move into sent/ may be missing. */
function isDelivered(scheduled: ScheduledEmail, id: string): boolean {
  return scheduled.id === id && scheduled.status === 'sent';
}

/** Whether a check sends an email with this send time; `scheduler list` and `status` call it overdue. */
export function isSendTimeReached(sendAt: string, now: number): boolean {
  // Not `<=`: a NaN sendAt (a damaged queue file) must still count as due.
  return !(new Date(sendAt).getTime() > now);
}

function isDue(scheduled: ScheduledEmail, id: string, now: number): boolean {
  return (
    scheduled.id === id &&
    scheduled.status !== 'failed' &&
    scheduled.status !== 'sent' &&
    isSendTimeReached(scheduled.sendAt, now)
  );
}

interface Delivery {
  outcome: 'sent' | 'failed' | 'deferred' | 'skipped';
  error?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const CANCEL_ALREADY_BEING_SENT = 'Cannot cancel email that is already being sent';

function scheduledEmailNotFound(scheduleId: string): string {
  return `Scheduled email "${scheduleId}" not found`;
}

function assertCancellable(scheduled: ScheduledEmail): void {
  if (scheduled.status === 'sending') {
    throw new Error(CANCEL_ALREADY_BEING_SENT);
  }
  if (scheduled.status !== 'pending') {
    throw new Error(`Cannot cancel email with status "${scheduled.status}"`);
  }
}

/** Chosen bound. An account name is a local label stored in the queue file, not a protocol field. */
const MAX_ACCOUNT_NAME_CHARS = 128;

function assertAccount(account: string): void {
  /* eslint-disable no-control-regex */
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — reject control chars in account names
  const control = /[\u0000-\u001F\u007F]/;
  /* eslint-enable no-control-regex */
  if (
    account.trim().length === 0 ||
    account.length > MAX_ACCOUNT_NAME_CHARS ||
    control.test(account)
  ) {
    throw new Error('Account name is not valid');
  }
}

function assertHeaderField(value: string, field: string, max: number): void {
  if (value.includes('\r') || value.includes('\n') || value.includes('\0')) {
    throw new Error(`${field} must not contain line breaks`);
  }
  validateInputLength(value, max, field);
}

function assertAddresses(values: string[] | undefined): void {
  values?.forEach((value) => {
    if (!recipientEmail.safeParse(value).success) {
      throw new Error(`Invalid recipient: ${value}`);
    }
  });
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function sendAtFieldsInvalid(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  return month > 12 || day > daysInMonth(year, month) || hour > 23 || minute > 59 || second > 59;
}

function parseSendAt(sendAt: string, now = Date.now()): Date {
  const match = sendAt.length <= 40 ? SEND_AT_RE.exec(sendAt) : null;
  if (!match) {
    throw new Error(`Invalid send_at date: ${sendAt}. Expected ${SEND_AT_FORMAT}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  // Date rolls 30 February and hour 24 forward. Check the fields before that.
  if (sendAtFieldsInvalid(year, month, day, hour, minute, second)) {
    throw new Error(`Invalid send_at date: ${sendAt}. Expected ${SEND_AT_FORMAT}`);
  }
  const date = new Date(sendAt);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid send_at date: ${sendAt}. Expected ${SEND_AT_FORMAT}`);
  }
  if (date.getTime() <= now) {
    throw new Error('send_at must be in the future');
  }
  if (date.getTime() - now > MAX_SCHEDULE_AHEAD_MS) {
    throw new Error(`send_at must be within ${MAX_SCHEDULE_AHEAD_MS / MS_PER_DAY} days`);
  }
  return date;
}

/** schedule_email audits the queueing. The send happens later, often in another process. */
async function auditDelivery(
  { id, account, to, cc, bcc, subject }: ScheduledEmail,
  result: 'ok' | 'error',
  error?: string,
  rejected?: string[],
): Promise<void> {
  await audit.log(
    'scheduled_send',
    account,
    { scheduleId: id, to, cc, bcc, subject, rejected },
    result,
    error,
  );
}

export default class SchedulerService {
  private readonly pendingDir: string;

  private readonly sentDir: string;

  // Parallel calls would each count before any of them writes.
  private scheduleChain: Promise<void> = Promise.resolve();

  constructor(
    private smtpService: SmtpService,
    private imapService: ImapService,
    queueDir: string = SCHEDULED_DIR,
  ) {
    this.pendingDir = queueDir;
    this.sentDir = path.join(queueDir, 'sent');
  }

  /**
   * Records store the resolved name, so the filter resolves the same way. A name
   * that resolves to no account, such as one since removed, filters as written.
   */
  private filterAccountName(accountName: string): string {
    try {
      return this.resolveAccountName(accountName);
    } catch {
      return accountName;
    }
  }

  resolveAccountName(accountName?: string): string {
    const imapWithResolver = this.imapService as ImapService & {
      resolveAccountName?: (name?: string) => string;
    };
    if (typeof imapWithResolver.resolveAccountName === 'function') {
      return imapWithResolver.resolveAccountName(accountName);
    }
    return accountName ?? '';
  }

  // -------------------------------------------------------------------------
  // Schedule a new email
  // -------------------------------------------------------------------------

  async schedule(
    account: string,
    options: {
      to: string[];
      subject: string;
      body: string;
      sendAt: string;
      cc?: string[];
      bcc?: string[];
      html?: boolean;
      inReplyTo?: string;
      references?: string[];
    },
  ): Promise<ScheduledEmail> {
    assertAccount(account);
    const recipients = [...options.to, ...(options.cc ?? []), ...(options.bcc ?? [])];
    if (options.to.length === 0) {
      throw new Error('At least one recipient is required');
    }
    if (recipients.length > MAX_SCHEDULE_RECIPIENTS) {
      throw new Error(`Too many recipients (maximum ${MAX_SCHEDULE_RECIPIENTS})`);
    }
    assertAddresses(options.to);
    assertAddresses(options.cc);
    assertAddresses(options.bcc);
    assertHeaderField(options.subject, 'Subject', MAX_HEADER_LINE_CHARS);
    validateInputLength(options.body, MAX_SCHEDULE_BODY_CHARS, 'Body');
    if (options.inReplyTo !== undefined) {
      assertHeaderField(options.inReplyTo, 'In-Reply-To', MAX_HEADER_LINE_CHARS);
    }
    options.references?.forEach((reference) => {
      assertHeaderField(reference, 'References', MAX_HEADER_LINE_CHARS);
    });
    const sendAtDate = parseSendAt(options.sendAt);

    return this.enqueueSchedule(async () => {
      const pendingCount = await this.countLiveSchedules();
      if (pendingCount >= MAX_PENDING_SCHEDULES) {
        throw new Error(`Too many scheduled emails (maximum ${MAX_PENDING_SCHEDULES})`);
      }

      const scheduled: ScheduledEmail = {
        id: crypto.randomUUID(),
        account,
        to: options.to,
        cc: options.cc,
        bcc: options.bcc,
        subject: options.subject,
        body: options.body,
        html: options.html ?? false,
        sendAt: sendAtDate.toISOString(),
        createdAt: new Date().toISOString(),
        status: 'pending',
        attempts: 0,
        inReplyTo: options.inReplyTo,
        references: options.references,
      };

      // Save IMAP draft (best-effort)
      try {
        const draftResult = await this.imapService.saveDraft(account, {
          to: options.to,
          subject: `[Scheduled: ${sendAtDate.toLocaleString()}] ${options.subject}`,
          body: options.body,
          cc: options.cc,
          html: options.html,
        });
        scheduled.draftMessageId = String(draftResult.id);
        scheduled.draftMailbox = draftResult.mailbox;
        scheduled.draftUidValidity = draftResult.uidValidity;
      } catch {
        // Draft mirror is best-effort
      }

      await this.writeScheduledFile(scheduled);
      return scheduled;
    });
  }

  // -------------------------------------------------------------------------
  // List scheduled emails
  // -------------------------------------------------------------------------

  async list(
    options: { account?: string; status?: 'pending' | 'sent' | 'failed' | 'all' } = {},
  ): Promise<ScheduledEmail[]> {
    const status = options.status ?? 'pending';
    const emails: ScheduledEmail[] = [];
    await this.prepareQueue('existing');

    // Read pending/sending/failed from main dir
    if (status !== 'sent') {
      const pending = await SchedulerService.readDir(this.pendingDir);
      emails.push(...pending);
    }

    // Read sent from sent/ subdir
    if (status === 'sent' || status === 'all') {
      const sent = await SchedulerService.readDir(this.sentDir);
      emails.push(...sent);
    }

    const account = options.account ? this.filterAccountName(options.account) : undefined;
    const filtered = account ? emails.filter((e) => e.account === account) : emails;

    // Filter by status unless "all"
    const selected = status === 'all' ? filtered : filtered.filter((e) => e.status === status);
    return selected.sort((a, b) => new Date(a.sendAt).getTime() - new Date(b.sendAt).getTime());
  }

  // -------------------------------------------------------------------------
  // Cancel a scheduled email
  // -------------------------------------------------------------------------

  async cancel(scheduleId: string): Promise<{ cancelled: boolean; draftDeleted: boolean }> {
    const filePath = queueFile(this.pendingDir, scheduleId);
    let claimToken: string | undefined;
    await this.prepareQueue('existing');

    try {
      const scheduled = await readQueueRecord(filePath);
      assertCancellable(scheduled);

      claimToken = await claimSchedule(this.pendingDir, scheduleId);
      if (!claimToken) {
        throw new Error(CANCEL_ALREADY_BEING_SENT);
      }

      const current = await readQueueRecordIfPresent(filePath);
      if (!current) {
        throw new Error(scheduledEmailNotFound(scheduleId));
      }
      assertCancellable(current);

      const draftDeleted = await this.removeDraftMirror(current);
      await fs.unlink(filePath);
      return { cancelled: true, draftDeleted };
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') {
        throw new Error(scheduledEmailNotFound(scheduleId));
      }
      throw err;
    } finally {
      if (claimToken) await releaseClaim(lockFile(this.pendingDir, scheduleId), claimToken);
    }
  }

  // -------------------------------------------------------------------------
  // Check and send overdue emails
  // -------------------------------------------------------------------------

  /* eslint-disable no-await-in-loop, no-continue -- Sequential file processing required */
  async checkAndSend(): Promise<{
    sent: number;
    failed: number;
    /** Held back by the rate limit; retried on a later check without using an attempt. */
    deferred: number;
    errors: string[];
  }> {
    const result = { sent: 0, failed: 0, deferred: 0, errors: [] as string[] };
    await this.prepareQueue('create');

    let files: string[];
    try {
      files = await fs.readdir(this.pendingDir);
    } catch {
      return result;
    }

    const jsonFiles = files.filter((f) => scheduleIdFromFilename(f));
    const now = Date.now();

    // eslint-disable-next-line no-restricted-syntax
    for (const file of jsonFiles) {
      const delivery = await this.processQueueFile(file, now);
      if (delivery.outcome === 'skipped') continue;
      if (delivery.outcome === 'sent') result.sent += 1;
      else if (delivery.outcome === 'deferred') result.deferred += 1;
      else result.failed += 1;
      if (delivery.error !== undefined) result.errors.push(`${file}: ${delivery.error}`);
    }

    return result;
  }
  /* eslint-enable no-await-in-loop, no-continue */

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private async enqueueSchedule<T>(task: () => Promise<T>): Promise<T> {
    const run = this.scheduleChain.then(task);
    this.scheduleChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async prepareQueue(mode: 'existing' | 'create'): Promise<void> {
    // CLI processes skip server startup. Restrict each parent before inspecting the child
    // so group members cannot swap directories. Listing must not create a missing queue.
    await restrictStateDir();
    const prepare = mode === 'create' ? ensurePrivateDir : tightenPrivateDir;
    await assertOwnDirectory(this.pendingDir, 'scheduled queue directory');
    await prepare(this.pendingDir);
    await assertOwnDirectory(this.sentDir, 'scheduled queue directory');
    await prepare(this.sentDir);
  }

  /**
   * Failed files stay in this directory and cancel accepts only pending,
   * so they must not consume the cap. The claim file is not a second entry:
   * the queue json stays, with status pending or sending, until send or cancel.
   */
  private async countLiveSchedules(): Promise<number> {
    await this.prepareQueue('create');
    const names = await fs.readdir(this.pendingDir);
    const statuses = await Promise.all(
      names.map(async (name) => {
        const id = scheduleIdFromFilename(name);
        if (!id) return undefined;
        try {
          const scheduled = await readQueueRecord(queueFile(this.pendingDir, id));
          return scheduled.status;
        } catch {
          return undefined;
        }
      }),
    );
    return statuses.filter((status) => status === 'pending' || status === 'sending').length;
  }

  private async writeScheduledFile(scheduled: ScheduledEmail): Promise<void> {
    await this.prepareQueue('create');
    const filePath = queueFile(this.pendingDir, scheduled.id);
    await writeFileAtomic(filePath, JSON.stringify(scheduled, null, 2));
  }

  private async processQueueFile(file: string, now: number): Promise<Delivery> {
    const id = scheduleIdFromFilename(file);
    if (!id) return { outcome: 'skipped' };
    const filePath = queueFile(this.pendingDir, id);
    let claimToken: string | undefined;
    let stopRenewal: (() => Promise<void>) | undefined;

    try {
      const scheduled = await readQueueRecord(filePath);
      const delivered = isDelivered(scheduled, id);
      if (!delivered && !isDue(scheduled, id, now)) return { outcome: 'skipped' };

      claimToken = await claimSchedule(this.pendingDir, id, now);
      if (!claimToken) return { outcome: 'skipped' };
      // Keep the claim fresh through the sent-record write, not just the SMTP exchange.
      stopRenewal = startClaimRenewal(lockFile(this.pendingDir, id), claimToken, CLAIM_RENEW_MS);
      if (delivered) return await this.settleDelivered(id);
      return await this.sendIfStillDue(filePath, id, now);
    } catch (err) {
      const errorMsg = errorMessage(err);
      return { outcome: 'failed', error: errorMsg };
    } finally {
      await stopRenewal?.();
      if (claimToken) await releaseClaim(lockFile(this.pendingDir, id), claimToken);
    }
  }

  /** Only the move into sent/ was lost. A failed move is tried again on the next check. */
  private async settleDelivered(id: string): Promise<Delivery> {
    await this.moveToSent(id).catch(() => undefined);
    return { outcome: 'skipped' };
  }

  private async sendIfStillDue(filePath: string, id: string, now: number): Promise<Delivery> {
    const fresh = await readQueueRecordIfPresent(filePath);
    if (!fresh || !isDue(fresh, id, now)) return { outcome: 'skipped' };
    // A previous worker may have died after SMTP accepted DATA. A stale claim
    // permits inspecting that record but cannot establish that a resend is safe.
    if (fresh.status === 'sending') {
      const error =
        'Delivery unknown after interruption. Check Sent and the recipient before rescheduling.';
      await this.writeScheduledFile({ ...fresh, status: 'failed', lastError: error });
      return { outcome: 'failed', error };
    }
    if (fresh.attempts >= MAX_ATTEMPTS) {
      fresh.status = 'failed';
      fresh.lastError = 'Max retry attempts exceeded';
      await this.writeScheduledFile(fresh);
      return { outcome: 'failed' };
    }
    return this.sendClaimedEmail(fresh, id);
  }

  private async sendClaimedEmail(queued: ScheduledEmail, id: string): Promise<Delivery> {
    const sending: ScheduledEmail = {
      ...queued,
      status: 'sending',
      attempts: queued.attempts + 1,
    };
    await this.writeScheduledFile(sending);

    let sendResult: SendResult;
    try {
      sendResult = await this.smtpService.sendEmail(sending.account, {
        to: sending.to,
        subject: sending.subject,
        body: sending.body,
        cc: sending.cc,
        bcc: sending.bcc,
        html: sending.html,
        messageId: this.smtpService.messageIdFor(sending.account, id),
        inReplyTo: sending.inReplyTo,
        references: sending.references,
      });
    } catch (err) {
      if (!(err instanceof RateLimitError)) {
        const error = errorMessage(err);
        await this.writeSendFailure(id, error);
        await auditDelivery(sending, 'error', error);
        return { outcome: 'failed', error };
      }
      // Nothing reached SMTP, so this check is not an attempt. Restore the record as it was queued.
      await this.writeScheduledFile({ ...queued, lastError: err.message });
      return { outcome: 'deferred' };
    }

    return this.recordDelivery(sending, sendResult);
  }

  private async removeDraftMirror(entry: ScheduledEmail): Promise<boolean> {
    const { account, draftMessageId, draftMailbox, draftUidValidity } = entry;
    // A UID alone can name another draft after a folder rebuild. Older queue files
    // and servers without APPENDUID cannot prove which generation we wrote to.
    if (!draftMessageId || !draftMailbox || !draftUidValidity) return false;
    try {
      parseMessageUid(draftMessageId);
      parseMessageUid(draftUidValidity, 'UIDVALIDITY');
      await this.imapService.deleteEmail(
        account,
        draftMessageId,
        draftMailbox,
        false,
        draftUidValidity,
      );
      return true;
    } catch {
      // Cleanup must never undo a cancellation or put accepted mail back on the queue.
      return false;
    }
  }

  /** SMTP accepted the message. Nothing here may send it back into the retry path. */
  private async recordDelivery(sending: ScheduledEmail, sendResult: SendResult): Promise<Delivery> {
    const refused = sendResult.rejected?.length
      ? `sent, but the server refused ${sendResult.rejected.join(', ')}`
      : undefined;
    const recordError = await this.recordSent({
      ...sending,
      status: 'sent',
      sentAt: new Date().toISOString(),
      sentMessageId: sendResult.messageId,
      lastError: refused,
    });
    await auditDelivery(sending, 'ok', undefined, sendResult.rejected);

    await this.removeDraftMirror(sending);
    const problems = [
      refused,
      recordError && `sent, but the queue record was not updated: ${recordError}`,
    ].filter(Boolean);
    return {
      outcome: 'sent',
      ...(problems.length > 0 ? { error: problems.join('; ') } : {}),
    };
  }

  /**
   * The first write is the commit point: a record that says sent is never due
   * again, so a crash or a failed move after it cannot resend the email. The
   * move into sent/ runs even when that write failed, because a rename needs
   * no free space and takes the email out of the due set.
   */
  private async recordSent(sent: ScheduledEmail): Promise<string | undefined> {
    let problem: string | undefined;
    try {
      await this.writeScheduledFile(sent);
    } catch (err) {
      problem = errorMessage(err);
    }
    try {
      await this.moveToSent(sent.id);
    } catch (err) {
      problem ??= errorMessage(err);
    }
    return problem;
  }

  private async moveToSent(id: string): Promise<void> {
    await fs.rename(queueFile(this.pendingDir, id), queueFile(this.sentDir, id));
  }

  private async writeSendFailure(id: string, errorMsg: string): Promise<void> {
    const filePath = queueFile(this.pendingDir, id);
    try {
      const scheduled = await readQueueRecord(filePath);
      scheduled.status = scheduled.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
      scheduled.lastError = errorMsg;
      await writeFileAtomic(filePath, JSON.stringify(scheduled, null, 2));
    } catch {
      // If we can't even update the file, skip
    }
  }

  private static async readDir(dirPath: string): Promise<ScheduledEmail[]> {
    const emails: ScheduledEmail[] = [];
    try {
      const files = await fs.readdir(dirPath);
      // eslint-disable-next-line no-restricted-syntax
      for (const file of files) {
        const id = scheduleIdFromFilename(file);
        if (!id) continue; // eslint-disable-line no-continue
        try {
          const scheduled = await readQueueRecord(queueFile(dirPath, id)); // eslint-disable-line no-await-in-loop
          if (scheduled.id !== id) continue; // eslint-disable-line no-continue
          emails.push(scheduled);
        } catch {
          // Skip corrupted files
        }
      }
    } catch {
      // Directory may not exist yet
    }
    return emails;
  }
}

export type SchedulerLog = (level: 'info' | 'warning', message: string) => Promise<void> | void;

async function reportCheck(
  check: Pick<SchedulerService, 'checkAndSend'>,
  log: SchedulerLog,
): Promise<void> {
  let result: Awaited<ReturnType<SchedulerService['checkAndSend']>>;
  try {
    result = await check.checkAndSend();
  } catch (err) {
    await log('warning', `Scheduled send check failed: ${errorMessage(err)}`);
    return;
  }
  if (result.sent > 0) await log('info', `Sent ${result.sent} scheduled email(s)`);
  if (result.failed > 0) await log('warning', `${result.failed} scheduled email(s) failed`);
  // eslint-disable-next-line no-restricted-syntax
  for (const error of result.errors) await log('warning', `Scheduled send error: ${error}`); // eslint-disable-line no-await-in-loop
  if (result.deferred > 0) {
    await log('info', `${result.deferred} scheduled email(s) held back by the rate limit`);
  }
}

/**
 * Checks the queue now and then every SCHEDULER_INTERVAL_MS. A check that is
 * still running when the timer fires is skipped rather than overlapped, so a
 * slow SMTP server cannot pile checks up. Returns a function that stops it.
 */
export function startSchedulerLoop(
  check: Pick<SchedulerService, 'checkAndSend'>,
  log: SchedulerLog,
): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    reportCheck(check, log)
      // Only the log sink can throw here; it must not stop the loop.
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, SCHEDULER_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
