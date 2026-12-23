/**
 * AI Hooks Service — intelligent email triage via MCP sampling.
 *
 * Listens for new email events on the event bus and:
 * - Matches static rules FIRST (fast, free, deterministic)
 * - Falls through to AI triage via `sampling/createMessage` if no rule matched
 * - Uses preset system prompts + custom instructions for AI triage
 * - Auto-applies labels and flags based on AI response
 * - Falls back to logging if sampling is unavailable
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { mcpLog } from '../logging.js';
import { delimitUntrusted } from '../safety/untrusted-content.js';
import type { EmailMeta, HookRule, HooksConfig } from '../types/index.js';
import type { EmailEventBus, NewEmailEvent } from './event-bus.js';
import eventBus from './event-bus.js';
import type ImapService from './imap.service.js';
import LocalCalendarService, { isSettledAddStatus } from './local-calendar.service.js';
import type { MailArrival } from './mail-arrival/index.js';
import type { AlertPayload, UrgencyLevel } from './notifier.service.js';
import NotifierService from './notifier.service.js';

import { buildSystemPrompt } from './presets.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TriageResult {
  priority?: 'urgent' | 'high' | 'normal' | 'low';
  labels?: string[];
  flag?: boolean;
  action?: string;
  addToCalendar?: boolean;
}

interface BatchEmail {
  account: string;
  mailbox: string;
  meta: EmailMeta;
}

interface RuleMatchResult {
  matched: true;
  rule: HookRule;
}

interface RuleNoMatch {
  matched: false;
}

type StaticMatchOutcome = RuleMatchResult | RuleNoMatch;

// ---------------------------------------------------------------------------
// Pattern matching helpers
// ---------------------------------------------------------------------------

/** Convert a glob-like pattern (with `*` wildcards and `|` OR) to a RegExp. */
function globToRegex(pattern: string): RegExp {
  const parts = pattern
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);
  const regexParts = parts.map((part) => {
    const escaped = part.replace(/[.+?^${}()[\]\\]/g, '\\$&');
    return escaped.replace(/\*/g, '.*');
  });
  return new RegExp(`^(?:${regexParts.join('|')})$`, 'i');
}

/** Test whether a value matches a glob pattern (case-insensitive). */
function matchesPattern(pattern: string, value: string): boolean {
  try {
    return globToRegex(pattern).test(value);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// HooksService
// ---------------------------------------------------------------------------

export default class HooksService {
  private config: HooksConfig;

  private imapService: ImapService;

  private lowLevelServer: Server | null = null;

  private samplingSupported = false;

  private pendingEmails: BatchEmail[] = [];

  private batchTimer: ReturnType<typeof setTimeout> | null = null;

  /** Each flush waits for the previous one, so two batches never handle mail at once. */
  private flushChain: Promise<void> = Promise.resolve();

  private rateCounter = 0;

  private rateResetTimer: ReturnType<typeof setInterval> | null = null;

  private started = false;

  private readonly resolvedSystemPrompt: string;

  private readonly notifier: NotifierService;

  private readonly localCalendar: LocalCalendarService;

  private mailArrival: MailArrival | null = null;

  private readonly events: EmailEventBus;

  private static readonly MAX_SAMPLING_PER_MIN = 10;

  /**
   * A resync after a long disconnect can report thousands of UIDs at once. Hooks act on
   * fresh mail; past this a single flush would hold the queue for minutes. Skipped mail
   * stays in the mailbox unchanged.
   */
  static readonly MAX_PENDING_EMAILS = 500;

  private readonly handleNewEmail = (event: NewEmailEvent): void => {
    this.onNewEmail(event);
  };

  constructor(
    config: HooksConfig,
    imapService: ImapService,
    deps?: {
      mailArrival?: MailArrival | null;
      events?: EmailEventBus;
    },
  ) {
    this.config = config;
    this.imapService = imapService;
    this.mailArrival = deps?.mailArrival ?? null;
    this.events = deps?.events ?? eventBus;
    this.notifier = new NotifierService(config.alerts);
    this.localCalendar = new LocalCalendarService();
    this.resolvedSystemPrompt = buildSystemPrompt(config.preset, {
      customInstructions: config.customInstructions,
      systemPrompt: config.systemPrompt,
    });
  }

  setMailArrival(instance: MailArrival | null): void {
    this.mailArrival = instance;
  }

  /** Returns the NotifierService instance for direct tool access. */
  getNotifier(): NotifierService {
    return this.notifier;
  }

  /** Returns the current hooks configuration. */
  getHooksConfig(): HooksConfig {
    return this.config;
  }

  /**
   * Start listening for email events once.
   * Call after the server is connected.
   * A later call does not move the sampling target; use `setSamplingTarget`.
   */
  start(lowLevelServer: Server, clientCapabilities: { sampling?: boolean }): void {
    if (this.started) return;
    this.lowLevelServer = lowLevelServer;
    this.samplingSupported = clientCapabilities.sampling === true;
    this.started = true;

    if (this.config.onNewEmail === 'none') {
      if (this.mailArrival) {
        mcpLog(
          'warning',
          'hooks',
          'system_one is enabled but on_new_email is none — not subscribing',
        ).catch(() => {});
      }
      return;
    }

    this.events.on('email:new', this.handleNewEmail);

    // Rate limit reset every 60s
    this.rateResetTimer = setInterval(() => {
      this.rateCounter = 0;
    }, 60_000);
    this.rateResetTimer.unref();

    const ruleCount = this.config.rules.length;
    mcpLog(
      'info',
      'hooks',
      `Hooks active: mode=${this.config.onNewEmail}, preset=${this.config.preset}, ` +
        `rules=${ruleCount}, sampling=${this.samplingSupported ? 'yes' : 'no'}`,
    ).catch(() => {});
  }

  /**
   * Point sampling at a live client. Null keeps static rules and does not call createMessage.
   */
  setSamplingTarget(server: Server | null): void {
    this.lowLevelServer = server;
    this.samplingSupported = server !== null;
  }

  stop(): void {
    this.started = false;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.pendingEmails = [];
    if (this.rateResetTimer) {
      clearInterval(this.rateResetTimer);
      this.rateResetTimer = null;
    }
    this.notifier.stop();
    this.events.off('email:new', this.handleNewEmail);
  }

  // -------------------------------------------------------------------------
  // Event handling + batching
  // -------------------------------------------------------------------------

  private onNewEmail(event: NewEmailEvent): void {
    const room = Math.max(0, HooksService.MAX_PENDING_EMAILS - this.pendingEmails.length);
    const accepted = event.emails.slice(0, room);
    const skipped = event.emails.length - accepted.length;
    if (skipped > 0) {
      mcpLog(
        'warning',
        'hooks',
        `Hook queue full (${HooksService.MAX_PENDING_EMAILS}): skipped ${skipped} new email(s) ` +
          `in ${event.account}/${event.mailbox}`,
      ).catch(() => {});
    }
    const items = accepted.map((meta) => ({
      account: event.account,
      mailbox: event.mailbox,
      meta,
    }));
    this.pendingEmails.push(...items);

    this.batchTimer ??= setTimeout(() => {
      this.flushChain = this.flushChain
        .then(async () => this.flushBatch())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          mcpLog('warning', 'hooks', `flushBatch failed: ${msg}`).catch(() => {});
        });
    }, this.config.batchDelay * 1000);
  }

  private async flushBatch(): Promise<void> {
    this.batchTimer = null;
    const batch = [...this.pendingEmails];
    this.pendingEmails = [];
    if (batch.length === 0) return;

    // Partition: static-rule-matched vs needs-AI-triage
    const ruleMatched: { email: BatchEmail; rule: HookRule }[] = [];
    const needsTriage: BatchEmail[] = [];

    batch.forEach((email) => {
      const outcome = HooksService.matchStaticRules(email, this.config.rules);
      if (outcome.matched) {
        ruleMatched.push({ email, rule: outcome.rule });
      } else {
        needsTriage.push(email);
      }
    });

    // Apply static rule actions
    if (ruleMatched.length > 0) {
      const ruleOps = ruleMatched.map(async ({ email, rule }) => this.applyStaticRule(email, rule));
      await Promise.allSettled(ruleOps);
    }

    // AI triage / System One for remaining emails
    if (needsTriage.length > 0) {
      if (this.mailArrival) {
        // Sequential: one systemOne per UID; fail-open per email.
        // eslint-disable-next-line no-restricted-syntax
        for (const email of needsTriage) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await this.mailArrival.handle(email);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // eslint-disable-next-line no-await-in-loop
            await mcpLog('warning', 'hooks', `MailArrival.handle failed: ${msg}`);
          }
          const payload: AlertPayload = {
            account: email.account,
            sender: email.meta.from,
            subject: email.meta.subject,
            uid: email.meta.id,
            messageId: email.meta.messageId,
            folder: email.mailbox,
            hasAttachments: email.meta.hasAttachments,
            priority: 'normal',
          };
          // eslint-disable-next-line no-await-in-loop
          await this.notifier.alert(payload);
        }
      } else if (this.config.onNewEmail === 'triage' && this.samplingSupported) {
        await this.triageBatch(needsTriage);
      } else {
        await this.notifyBatch(needsTriage);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Static rule matching
  // -------------------------------------------------------------------------

  static matchStaticRules(email: BatchEmail, rules: HookRule[]): StaticMatchOutcome {
    const matched = rules.find((rule) => HooksService.emailMatchesRule(email, rule));
    return matched ? { matched: true, rule: matched } : { matched: false };
  }

  private static emailMatchesRule(email: BatchEmail, rule: HookRule): boolean {
    const { match } = rule;
    const fromAddr = email.meta.from.address;
    const toPattern = match.to;
    const { subject } = email.meta;

    // All specified match conditions must pass (AND logic)
    if (match.from && !matchesPattern(match.from, fromAddr)) {
      return false;
    }
    if (toPattern && !email.meta.to.some((t) => matchesPattern(toPattern, t.address))) {
      return false;
    }
    if (match.subject && !matchesPattern(match.subject, subject)) {
      return false;
    }

    // At least one condition must be non-empty: the checks above skip an empty pattern too
    return [match.from, match.to, match.subject].some(Boolean);
  }

  private async applyStaticRule(email: BatchEmail, rule: HookRule): Promise<void> {
    const { actions } = rule;

    // Apply labels
    if (actions.labels?.length) {
      const labelOps = actions.labels.map(async (label) => {
        try {
          await this.imapService.addLabel(email.account, email.meta.id, email.mailbox, label);
        } catch {
          await mcpLog(
            'warning',
            'hooks',
            `Could not add label "${label}" to email ${email.meta.id}`,
          );
        }
      });
      await Promise.allSettled(labelOps);
    }

    // Apply flag
    if (actions.flag) {
      try {
        await this.imapService.setFlags(email.account, email.meta.id, email.mailbox, 'flag');
      } catch {
        await mcpLog('warning', 'hooks', `Could not flag email ${email.meta.id}`);
      }
    }

    // Mark read
    if (actions.markRead) {
      try {
        await this.imapService.setFlags(email.account, email.meta.id, email.mailbox, 'read');
      } catch {
        await mcpLog('warning', 'hooks', `Could not mark email ${email.meta.id} as read`);
      }
    }

    // Send alert via notifier (rule with alert=true forces desktop notification)
    const payload: AlertPayload = {
      account: email.account,
      sender: email.meta.from,
      subject: email.meta.subject,
      uid: email.meta.id,
      messageId: email.meta.messageId,
      folder: email.mailbox,
      hasAttachments: email.meta.hasAttachments,
      priority: actions.flag ? 'high' : 'normal',
      labels: actions.labels,
      ruleName: rule.name,
    };
    await this.notifier.alert(payload, actions.alert === true);

    // Add to calendar if rule requests it or global auto_calendar is on
    if (actions.addToCalendar ?? this.config.autoCalendar) {
      try {
        await this.addToCalendarOnce(email, 'already processed once');
      } catch (err) {
        // A damaged or busy state file must not keep the email from being moved.
        const msg = err instanceof Error ? err.message : String(err);
        await mcpLog('warning', 'hooks', `Calendar auto-add failed: ${msg}`);
      }
    }

    // Last: a MOVE gives the email another folder and UID, and the calendar add still reads it here.
    if (actions.moveTo) {
      try {
        await this.imapService.moveEmail(
          email.account,
          email.meta.id,
          email.mailbox,
          actions.moveTo,
        );
      } catch {
        await mcpLog(
          'warning',
          'hooks',
          `Could not move email ${email.meta.id} to ${actions.moveTo}`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Notify mode (alerts-aware fallback)
  // -------------------------------------------------------------------------

  private async notifyBatch(emails: BatchEmail[]): Promise<void> {
    const ops = emails.map(async (e) => {
      const payload: AlertPayload = {
        account: e.account,
        sender: e.meta.from,
        subject: e.meta.subject,
        uid: e.meta.id,
        messageId: e.meta.messageId,
        folder: e.mailbox,
        hasAttachments: e.meta.hasAttachments,
        priority: 'normal',
      };
      return this.notifier.alert(payload);
    });
    await Promise.allSettled(ops);
  }

  // -------------------------------------------------------------------------
  // Triage mode (AI sampling with preset prompts)
  // -------------------------------------------------------------------------

  private async triageBatch(emails: BatchEmail[]): Promise<void> {
    if (this.rateCounter >= HooksService.MAX_SAMPLING_PER_MIN) {
      await mcpLog('warning', 'hooks', 'Sampling rate limit reached — falling back to notify');
      await this.notifyBatch(emails);
      return;
    }

    // Skip AI for notification-only preset
    if (this.config.preset === 'notification-only' || !this.resolvedSystemPrompt) {
      await this.notifyBatch(emails);
      return;
    }

    this.rateCounter += 1;

    const emailSummaries = emails.map((e, i) => HooksService.formatEmailSummary(e, i)).join('\n\n');
    const userPrompt = `Analyze these ${emails.length} new email(s):\n\n${emailSummaries}`;

    try {
      const srv = this.lowLevelServer;
      if (!srv) throw new Error('Server not available');

      const result = await srv.createMessage({
        messages: [{ role: 'user', content: { type: 'text', text: userPrompt } }],
        systemPrompt: this.resolvedSystemPrompt,
        maxTokens: 1000,
        modelPreferences: {
          hints: [{ name: 'fast' }],
          speedPriority: 0.8,
          intelligencePriority: 0.5,
        },
      });

      const text = result.model && result.content?.type === 'text' ? result.content.text : '';

      const triageResults = HooksService.parseTriageResponse(text, emails.length);
      await this.applyTriageResults(emails, triageResults);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await mcpLog('warning', 'hooks', `Sampling failed: ${errMsg} — falling back to notify`);
      await this.notifyBatch(emails);
    }
  }

  private static formatEmailSummary(e: BatchEmail, index: number): string {
    const flagIcons = [
      e.meta.flagged ? '⭐' : '',
      e.meta.seen ? '👁️' : '🆕',
      e.meta.hasAttachments ? '📎' : '',
    ].join('');
    return delimitUntrusted(
      `[${index + 1}] From: ${e.meta.from.name ?? e.meta.from.address}\n` +
        `    Subject: ${e.meta.subject}\n` +
        `    Date: ${e.meta.date}\n` +
        `    Flags: ${flagIcons}`,
    );
  }

  // -------------------------------------------------------------------------
  // Triage application
  // -------------------------------------------------------------------------

  private async applyTriageResults(emails: BatchEmail[], results: TriageResult[]): Promise<void> {
    const ops = emails.map(async (email, i) => this.applySingleTriage(email, results[i] ?? {}));
    await Promise.allSettled(ops);
  }

  private async applySingleTriage(email: BatchEmail, triage: TriageResult): Promise<void> {
    // Auto-label
    if (this.config.autoLabel && triage.labels?.length) {
      const labelOps = triage.labels.map(async (label) => {
        try {
          await this.imapService.addLabel(email.account, email.meta.id, email.mailbox, label);
        } catch {
          await mcpLog(
            'warning',
            'hooks',
            `Could not add label "${label}" to email ${email.meta.id}`,
          );
        }
      });
      await Promise.allSettled(labelOps);
    }

    // Auto-flag
    if (this.config.autoFlag && triage.flag) {
      try {
        await this.imapService.setFlags(email.account, email.meta.id, email.mailbox, 'flag');
      } catch {
        await mcpLog('warning', 'hooks', `Could not flag email ${email.meta.id}`);
      }
    }

    // Route through notifier for urgency-based alerts
    const priority: UrgencyLevel = triage.priority ?? 'normal';
    const payload: AlertPayload = {
      account: email.account,
      sender: email.meta.from,
      subject: email.meta.subject,
      uid: email.meta.id,
      messageId: email.meta.messageId,
      folder: email.mailbox,
      hasAttachments: email.meta.hasAttachments,
      priority,
      labels: triage.labels,
    };
    await this.notifier.alert(payload);
    if (triage.action) {
      await mcpLog('info', 'hooks', `   Action: ${triage.action}`);
    }

    // Add to calendar if AI triage requested it or global auto_calendar is on
    if (triage.addToCalendar ?? this.config.autoCalendar) {
      await this.addToCalendarOnce(email, 'already processed once — instruct AI to add again');
    }
  }

  // -------------------------------------------------------------------------
  // Calendar auto-add helper
  // -------------------------------------------------------------------------

  /** Marks the email processed only after a settled outcome, so a failed add leaves it eligible. */
  private async addToCalendarOnce(email: BatchEmail, skipReason: string): Promise<void> {
    const { isCalendarProcessed, markCalendarProcessed } = await import(
      '../utils/calendar-state.js'
    );
    const { id, messageId } = email.meta;
    if (await isCalendarProcessed(email.account, id, email.mailbox, messageId)) {
      await mcpLog(
        'info',
        'hooks',
        `Calendar: skipping auto-add for ${email.meta.id} (${skipReason})`,
      );
      return;
    }
    if (await this.applyCalendarAction(email)) {
      await markCalendarProcessed(
        email.account,
        id,
        'event',
        email.meta.subject,
        email.mailbox,
        messageId,
      );
    }
  }

  /**
   * True when the user's calendar settled the event (added, already there, or declined
   * in the dialog). A timed-out dialog, a missing display, a thrown error or a mail that
   * cancels or answers an invitation is false.
   */
  private async applyCalendarAction(email: BatchEmail): Promise<boolean> {
    const { buildCalendarNotes } = await import('../utils/calendar-notes.js');
    const { extractConferenceDetails } = await import('../utils/conference-details.js');
    const { extractMeetingUrl } = await import('../utils/meeting-url.js');
    const { default: prepareCalendarAttachmentDir } = await import(
      '../utils/calendar-attachments.js'
    );

    try {
      const full = await this.imapService.getEmail(email.account, email.meta.id, email.mailbox);
      const bodyText = full.bodyText ?? '';
      const bodyHtml = full.bodyHtml ?? '';
      const combined = `${bodyText}\n${bodyHtml}`;

      // Try ICS extraction
      let start = new Date(full.date);
      let end = new Date(start.getTime() + 60 * 60 * 1000);
      let location: string | undefined;
      let icsUid: string | undefined;

      try {
        const { default: CalSvc, isInvitation } = await import('./calendar.service.js');
        const calSvc = new CalSvc();
        const icsContents = await this.imapService.getCalendarParts(
          email.account,
          email.mailbox,
          email.meta.id,
        );
        if (icsContents.length > 0) {
          const events = calSvc.extractFromParts(icsContents);
          const event = events.find(isInvitation);
          if (event) {
            // An invitation without DTSTART has an empty start: keep the mail date.
            if (event.start !== '') {
              start = new Date(event.start);
              end = new Date(event.end);
            }
            location = event.location;
            icsUid = event.uid;
          } else if (events.length > 0) {
            // The times are those of the original meeting, so an add would put a meeting that
            // was called off, or that is already in the calendar, there as a new event.
            await mcpLog(
              'info',
              'hooks',
              `Calendar: skipping auto-add for ${email.meta.id} (a cancellation or a reply, not an invitation)`,
            );
            return false;
          }
        }
      } catch {
        // ICS extraction is best-effort
      }

      const meetingUrl = extractMeetingUrl(combined);
      const conference = extractConferenceDetails(bodyText !== '' ? bodyText : bodyHtml);

      // Save attachments
      let savedAttachments: Awaited<ReturnType<typeof this.imapService.saveEmailAttachments>> = [];
      if (full.attachments.length > 0) {
        const destDir = await prepareCalendarAttachmentDir(
          email.account,
          email.meta.id,
          email.mailbox,
        );
        savedAttachments = await this.imapService.saveEmailAttachments(
          email.account,
          email.meta.id,
          email.mailbox,
          destDir,
        );
      }

      const notes = buildCalendarNotes({
        emailFrom: full.from.name ? `${full.from.name} <${full.from.address}>` : full.from.address,
        emailSubject: full.subject,
        emailDate: new Date(full.date).toLocaleString(),
        meetingUrl: meetingUrl?.url,
        meetingUrlLabel: meetingUrl?.label,
        dialIn: conference?.dialIn,
        meetingId: conference?.meetingId,
        passcode: conference?.passcode,
        conferenceProvider: conference?.provider,
        bodyExcerpt: bodyText !== '' ? bodyText : bodyHtml,
        savedAttachments,
      });

      const result = await this.localCalendar.addEvent(
        {
          title: full.subject,
          start,
          end,
          location,
          notes,
          url: meetingUrl?.url,
          urlLabel: meetingUrl?.label,
          alarmMinutes: this.config.calendarAlarmMinutes ?? 15,
          savedAttachments,
          dialIn: conference?.dialIn,
          meetingId: conference?.meetingId,
          passcode: conference?.passcode,
          icsUid,
        },
        this.config.calendarName !== '' ? this.config.calendarName : undefined,
        { confirm: this.config.calendarConfirm !== false },
      );

      const settled = isSettledAddStatus(result.status);
      await mcpLog(settled ? 'info' : 'warning', 'hooks', `Calendar: ${result.message}`);
      return settled;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await mcpLog('warning', 'hooks', `Calendar auto-add failed: ${msg}`);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Response parsing
  // -------------------------------------------------------------------------

  static parseTriageResponse(text: string, expectedCount: number): TriageResult[] {
    try {
      const cleaned = text.replace(/```(?:json)?\n?/g, '').trim();
      const parsed = JSON.parse(cleaned) as unknown;

      if (Array.isArray(parsed)) {
        return parsed.slice(0, expectedCount).map(HooksService.sanitizeTriageResult);
      }
      if (typeof parsed === 'object' && parsed !== null) {
        return [HooksService.sanitizeTriageResult(parsed)];
      }
    } catch {
      // Parse failure — return empty results
    }
    return Array.from({ length: expectedCount }, () => ({}));
  }

  static sanitizeTriageResult(raw: unknown): TriageResult {
    if (typeof raw !== 'object' || raw === null) return {};
    const obj = raw as Record<string, unknown>;
    return {
      priority: ['urgent', 'high', 'normal', 'low'].includes(obj.priority as string)
        ? (obj.priority as TriageResult['priority'])
        : undefined,
      labels: Array.isArray(obj.labels)
        ? obj.labels.filter((l): l is string => typeof l === 'string').slice(0, 5)
        : undefined,
      flag: typeof obj.flag === 'boolean' ? obj.flag : undefined,
      action: typeof obj.action === 'string' ? obj.action.slice(0, 200) : undefined,
      addToCalendar: typeof obj.add_to_calendar === 'boolean' ? obj.add_to_calendar : undefined,
    };
  }
}
