/**
 * IMAP IDLE Watcher — real-time email monitoring.
 *
 * Maintains dedicated IMAP connections per account using IDLE to detect
 * new emails in real-time. Emits events on the shared event bus.
 *
 * Key design decisions:
 * - Separate ImapFlow connections from ConnectionManager (an idling connection serves no tools)
 * - Auto-reconnect with jittered exponential backoff on connection failures
 * - Tracks last-seen UID per folder to detect genuinely new messages
 */

import type { MailboxLockObject } from 'imapflow';
import { ImapFlow } from 'imapflow';
import { buildImapAuth } from '../connections/auth.js';
import { INITIAL_BACKOFF_MS, nextBackoff, withJitter } from '../connections/backoff.js';
import { bindImapLifecycle, buildImapFlowOptions } from '../connections/manager.js';
import type { AccessTokenSource } from '../connections/types.js';
import { mcpLog } from '../logging.js';
import type { AccountConfig, EmailMeta, WatcherConfig } from '../types/index.js';
import toIsoDate from '../utils/iso-date.js';
import MAX_MIME_DEPTH from '../utils/mime-depth.js';
import type { EmailEventBus } from './event-bus.js';
import eventBus from './event-bus.js';
import OAuthService from './oauth.service.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface IdleState {
  client: ImapFlow | null;
  account: AccountConfig;
  folder: string;
  lastSeenUid: number;
  /** UIDVALIDITY of the last select; null until the first one succeeds. */
  uidValidity: bigint | null;
  generation: AbortController;
  /** End UIDs of outstanding envelope batches, in reverse order. */
  ends: number[];
  retryTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  stopped: boolean;
}

export interface WatcherStatus {
  account: string;
  folder: string;
  connected: boolean;
  lastSeenUid: number;
}

// ---------------------------------------------------------------------------
// System flags excluded from label extraction
// ---------------------------------------------------------------------------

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

  const from = msg.envelope?.from?.[0];
  const to = msg.envelope?.to ?? [];

  return {
    id: String(msg.uid),
    subject: msg.envelope?.subject ?? '(no subject)',
    from: { name: from?.name, address: from?.address ?? '' },
    to: to.map((a) => ({ name: a.name, address: a.address ?? '' })),
    date: toIsoDate(msg.envelope?.date),
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    hasAttachments: structureHasAttachments(msg.bodyStructure),
    labels,
    messageId: msg.envelope?.messageId,
  };
}

// ---------------------------------------------------------------------------
// WatcherService
// ---------------------------------------------------------------------------

/**
 * These connections only idle, so imapflow's 15 s default would just hold back the notice for
 * mail that lands right after a fetch.
 */
export const AUTO_IDLE_DELAY_MS = 1_000;

function closeQuietly(client: ImapFlow): void {
  try {
    client.close();
  } catch {
    /* already closed */
  }
}

// Limit the metadata fetched ahead of hooks. Small notices take a single round trip.
const FETCH_BATCH = 100;

async function batchEnds(client: ImapFlow, after: number): Promise<number[]> {
  const uids: number[] = [];
  // UID gaps can be arbitrarily large after expunges. Split on actual messages.
  // eslint-disable-next-line no-restricted-syntax
  for await (const { uid } of client.fetch(`${after + 1}:*`, { uid: true }, { uid: true })) {
    if (uid > after) uids.push(uid);
  }
  uids.sort((a, b) => a - b);
  return uids.filter((_, i) => (i + 1) % FETCH_BATCH === 0 || i === uids.length - 1).reverse();
}

export default class WatcherService {
  private idleStates = new Map<string, IdleState>();

  private readonly deferred = new Set<string>();

  private readonly resume = (): void => {
    const waiting = [...this.deferred];
    this.deferred.clear();
    waiting.forEach((key) => {
      this.handleNewEmails(key, Infinity).catch(() => {});
    });
  };

  private config: WatcherConfig;

  private accounts: AccountConfig[];

  constructor(
    config: WatcherConfig,
    accounts: AccountConfig[],
    private readonly events: EmailEventBus = eventBus,
    private readonly tokens: AccessTokenSource = new OAuthService(),
  ) {
    this.config = config;
    this.accounts = accounts;
  }

  async start(): Promise<void> {
    if (!this.config.enabled || this.idleStates.size) return;
    this.events.on('hooks:drain', this.resume);

    const { folders } = this.config;
    const startOps: Promise<void>[] = [];
    this.accounts.forEach((account) => {
      folders.forEach((folder) => {
        startOps.push(this.startIdle(account, folder));
      });
    });
    await Promise.allSettled(startOps);
  }

  async stop(): Promise<void> {
    this.events.off('hooks:drain', this.resume);
    this.deferred.clear();
    const stopOps = [...this.idleStates.values()].map(async (state) => {
      this.updateState(WatcherService.stateKey(state), { stopped: true });
      state.generation.abort();
      if (state.retryTimer) clearTimeout(state.retryTimer);
      const { client } = state;
      try {
        if (client?.usable) await client.logout();
        // Still logging in: close the socket instead of waiting for a session to log out of.
        else if (client) closeQuietly(client);
      } catch {
        /* ignore */
      }
    });
    await Promise.allSettled(stopOps);
    this.idleStates.clear();
  }

  getStatus(): WatcherStatus[] {
    return [...this.idleStates.values()].map((state) => ({
      account: state.account.name,
      folder: state.folder,
      connected: state.client?.usable === true,
      lastSeenUid: state.lastSeenUid,
    }));
  }

  // -------------------------------------------------------------------------
  // State helpers (avoid param reassignment)
  // -------------------------------------------------------------------------

  private static stateKey(state: IdleState): string {
    return `${state.account.name}:${state.folder}`;
  }

  private updateState(key: string, updates: Partial<IdleState>): void {
    const state = this.idleStates.get(key);
    if (state) Object.assign(state, updates);
  }

  private forgetClient(key: string, client: ImapFlow): void {
    if (this.idleStates.get(key)?.client !== client) return;
    this.updateState(key, { client: null });
    this.scheduleRetry(key);
  }

  // -------------------------------------------------------------------------
  // IDLE connection lifecycle
  // -------------------------------------------------------------------------

  private async startIdle(account: AccountConfig, folder: string): Promise<void> {
    const key = `${account.name}:${folder}`;
    this.idleStates.set(key, {
      client: null,
      account,
      folder,
      lastSeenUid: 0,
      uidValidity: null,
      generation: new AbortController(),
      ends: [],
      retryTimer: null,
      backoffMs: INITIAL_BACKOFF_MS,
      stopped: false,
    });
    await this.connectIdle(key);
  }

  private async connectIdle(key: string): Promise<void> {
    const state = this.idleStates.get(key);
    if (!state || state.stopped) return;

    let client: ImapFlow | undefined;
    try {
      const auth = await buildImapAuth(state.account, this.tokens);
      // stop() cannot close a client that does not exist yet.
      if (state.stopped) return;

      client = new ImapFlow({
        ...buildImapFlowOptions(state.account, {
          maxIdleTime: this.config.idleTimeout * 1000,
          autoIdleDelay: AUTO_IDLE_DELAY_MS,
        }),
        auth,
      });
      const current = client;
      this.updateState(key, { client: current });
      // Bound before connect: the client is in the state from here on, so a close during login,
      // from stop() or from imapflow after a socket error, must reach forgetClient too.
      bindImapLifecycle(state.account.name, current, () => {
        this.forgetClient(key, current);
      });
      let selected = false;
      current.on('exists', (data: { path: string; count: number; prevCount: number }) => {
        if (selected && state.client === current && data.count > data.prevCount) {
          this.handleNewEmails(key, data.count - data.prevCount).catch(() => {});
        }
      });

      await current.connect();

      // Opened without a lock: imapflow starts IDLE only on a connection no lock is held on.
      const { uidNext, uidValidity } = await current.mailboxOpen(state.folder);
      if (state.stopped || state.client !== current) return;
      selected = true;
      if (state.uidValidity !== uidValidity) {
        state.generation.abort();
        this.deferred.delete(key);
        this.updateState(key, { generation: new AbortController(), ends: [] });
      }
      // A reconnect carries on after the last UID it reported, unless the server renumbered.
      const resumeAfter = state.uidValidity === uidValidity ? state.lastSeenUid : uidNext - 1;

      this.updateState(key, {
        lastSeenUid: resumeAfter,
        uidValidity,
        // A successful SELECT alone does not mean a refused catch-up FETCH has recovered.
        backoffMs: uidNext - 1 > resumeAfter ? state.backoffMs : INITIAL_BACKOFF_MS,
      });

      await mcpLog(
        'info',
        'watcher',
        `IDLE started: ${state.account.name}/${state.folder} (uid > ${resumeAfter})`,
      );

      // Mail delivered while the connection was down raises no EXISTS on the new one.
      if (uidNext - 1 > resumeAfter) {
        this.handleNewEmails(key, uidNext - 1 - resumeAfter).catch(() => {});
      }
    } catch (err) {
      // imapflow leaves the socket open when SELECT is refused.
      if (client) closeQuietly(client);
      const errMsg = err instanceof Error ? err.message : String(err);
      await mcpLog(
        'warning',
        'watcher',
        `IDLE connect failed for ${state.account.name}/${state.folder}: ${errMsg}`,
      );
      this.scheduleRetry(key);
    }
  }

  private scheduleRetry(key: string): void {
    const state = this.idleStates.get(key);
    // Both the close event and the failed connect ask; one pending attempt is enough.
    if (!state || state.stopped || state.retryTimer) return;

    const { backoffMs } = state;
    const delayMs = withJitter(backoffMs);
    mcpLog(
      'info',
      'watcher',
      `Retrying ${state.account.name}/${state.folder} in ${delayMs}ms`,
    ).catch(() => {});

    const timer = setTimeout(() => {
      this.updateState(key, { retryTimer: null, backoffMs: nextBackoff(backoffMs) });
      // A refused FETCH can leave IDLE usable but no later EXISTS may arrive.
      const retry = state.client?.usable
        ? this.handleNewEmails(key, Infinity)
        : this.connectIdle(key);
      retry.catch(() => {});
    }, delayMs);
    timer.unref();

    this.updateState(key, { retryTimer: timer });
  }

  // -------------------------------------------------------------------------
  // New email detection
  // -------------------------------------------------------------------------

  private slots(state: IdleState): number {
    return this.events.hookSlots?.(state.account.name) ?? Infinity;
  }

  private async handleNewEmails(key: string, count: number): Promise<void> {
    const state = this.idleStates.get(key);
    const client = state?.client;
    if (!state || !client) return;
    const paused = () => state.stopped || state.retryTimer !== null || this.deferred.has(key);
    if (paused()) return;

    let lock: MailboxLockObject | undefined;
    try {
      lock = await client.getMailboxLock(state.folder);
      if (state.client !== client || paused()) return;
      if (count > FETCH_BATCH || state.ends.length) {
        // A delayed folder can receive more mail before the hooks queue drains.
        const ends = await batchEnds(client, state.ends[0] ?? state.lastSeenUid);
        if (state.stopped || state.client !== client) return;
        this.updateState(key, { ends: ends.concat(state.ends) });
      }
      do {
        if (!this.slots(state)) {
          this.deferred.add(key);
          return;
        }
        // eslint-disable-next-line no-await-in-loop -- the next range starts at the last accepted UID
        const complete = await this.publishBatch(client, state);
        if (!complete) return;
        state.ends.pop();
      } while (state.ends.length && state.client === client && !state.stopped);
      if (state.client === client) this.updateState(key, { backoffMs: INITIAL_BACKOFF_MS });
    } catch (err) {
      if (state.client === client) this.scheduleRetry(key);
      const errMsg = err instanceof Error ? err.message : String(err);
      await mcpLog('warning', 'watcher', `Failed to fetch new emails: ${errMsg}`);
    } finally {
      lock?.release();
    }
  }

  private async publishBatch(client: ImapFlow, state: IdleState): Promise<boolean> {
    const range = `${state.lastSeenUid + 1}:${state.ends.at(-1) ?? '*'}`;
    const emails: EmailMeta[] = [];
    // eslint-disable-next-line no-restricted-syntax -- drain the FETCH before releasing the lock
    for await (const msg of client.fetch(
      range,
      { uid: true, envelope: true, flags: true, bodyStructure: true },
      { uid: true },
    )) {
      // `N:*` also matches the newest message when no UID reaches N.
      if (msg.uid > state.lastSeenUid) emails.push(buildEmailMeta(msg));
    }
    if (state.stopped || state.client !== client) return false;
    const key = WatcherService.stateKey(state);
    // A second account can fill the queue while FETCH is in flight.
    emails.sort((a, b) => Number(a.id) - Number(b.id));
    const accepted = emails.slice(0, this.slots(state));
    if (accepted.length < emails.length) this.deferred.add(key);
    const last = accepted.at(-1);
    if (last) {
      this.events.emit('email:new', {
        account: state.account.name,
        mailbox: state.folder,
        uidValidity: state.uidValidity?.toString(),
        signal: state.generation.signal,
        emails: accepted,
      });
      this.updateState(key, { lastSeenUid: Number(last.id) });
      await mcpLog(
        'info',
        'watcher',
        `${accepted.length} new email(s) in ${state.account.name}/${state.folder}`,
      );
    }
    return accepted.length === emails.length;
  }
}
