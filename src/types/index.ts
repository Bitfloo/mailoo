/**
 * Shared TypeScript types for the Mailoo.
 */

import type { ToolsetProfile } from './config.js';

export type { ToolsetProfile } from './config.js';

// ---------------------------------------------------------------------------
// Address
// ---------------------------------------------------------------------------

export interface EmailAddress {
  name?: string;
  address: string;
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export interface ImapConfig {
  host: string;
  port: number;
  tls: boolean;
  starttls: boolean;
  verifySsl: boolean;
  /** Opt out of IMAP4rev2 (broken SEARCH/ESEARCH on some hosts, e.g. Strato). */
  disableImap4rev2?: boolean;
  /** ManageSieve host (defaults to IMAP host). */
  sieveHost?: string;
  /** ManageSieve port (defaults to 4190). */
  sievePort?: number;
}

export interface SmtpConfig {
  host: string;
  port: number;
  tls: boolean;
  starttls: boolean;
  verifySsl: boolean;
  pool?: {
    enabled: boolean;
    maxConnections: number;
    maxMessages: number;
  };
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

export interface OAuth2Config {
  provider: 'google' | 'microsoft' | 'custom';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  tokenExpiry?: number;
  // Custom provider endpoints (only when provider = "custom")
  tokenUrl?: string;
  authUrl?: string;
  scopes?: string[];
}

export interface AccountConfig {
  name: string;
  email: string;
  fullName?: string;
  username: string;
  password?: string;
  oauth2?: OAuth2Config;
  /**
   * Folder the Sent copy is filed in. Needed when the server advertises no SPECIAL-USE
   * (OVH MX Plan): the client then guesses by name and can pick an empty folder nobody reads.
   */
  sentMailbox?: string;
  imap: ImapConfig;
  smtp: SmtpConfig;
}

export interface WatcherConfig {
  enabled: boolean;
  folders: string[];
  idleTimeout: number;
}

// ---------------------------------------------------------------------------
// Hook Rules
// ---------------------------------------------------------------------------

export interface HookRuleMatch {
  from?: string;
  to?: string;
  subject?: string;
}

export interface HookRuleActions {
  labels?: string[];
  flag?: boolean;
  markRead?: boolean;
  alert?: boolean;
  /** Add the email's calendar event to the local calendar (triggers confirmation dialog). */
  addToCalendar?: boolean;
  /** IMAP mailbox path to MOVE into after STORE (Proton: `Labels/Foo`, not addLabel). */
  moveTo?: string;
}

export interface HookRule {
  name: string;
  match: HookRuleMatch;
  actions: HookRuleActions;
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export interface AlertsConfig {
  desktop: boolean;
  sound: boolean;
  urgencyThreshold: 'urgent' | 'high' | 'normal' | 'low';
  webhookUrl: string;
  webhookEvents: ('urgent' | 'high' | 'normal' | 'low')[];
  /** When true, webhook URLs may use loopback and non-global addresses. */
  allowPrivateWebhooks?: boolean;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export interface HooksConfig {
  accounts?: string[];
  onNewEmail: 'triage' | 'notify' | 'none';
  preset: 'inbox-zero' | 'gtd' | 'priority-focus' | 'notification-only' | 'custom';
  autoLabel: boolean;
  autoFlag: boolean;
  batchDelay: number;
  customInstructions?: string;
  systemPrompt?: string;
  rules: HookRule[];
  alerts: AlertsConfig;
  /** Automatically add calendar events detected in new emails to the local calendar. */
  autoCalendar?: boolean;
  /** Target calendar name for auto-add (empty = default calendar). */
  calendarName?: string;
  /** Minutes before event to show an alert (default: 15). */
  calendarAlarmMinutes?: number;
  /** Show a native confirmation dialog before adding (default: true). */
  calendarConfirm?: boolean;
}

export interface SystemOneFolderSpec {
  path: string;
  description: string;
  falseCriteria?: string;
  priority?: number;
}

export interface SystemOneThresholds {
  folderFitMin: number;
  spamHigh: number;
  spamUncertainLow: number;
  spamUncertainHigh: number;
  injectionHigh: number;
  importanceFlagMin: number;
  importanceMinConfidence: number;
  isCriticalMin: number;
}

export interface SystemOneConfig {
  enabled: boolean;
  model: string;
  includeBody: boolean;
  bodyMaxChars: number;
  autoMove: boolean;
  autoFlag: boolean;
  folders: SystemOneFolderSpec[];
  sourceFolders: string[];
  thresholds: SystemOneThresholds;
}

export interface AppConfig {
  settings: {
    rateLimit: number;
    readOnly: boolean;
    toolset?: ToolsetProfile;
    defaultAccount?: string;
    /** After SMTP send, APPEND a copy to the \\Sent mailbox (default true). */
    saveToSent: boolean;
    watcher: WatcherConfig;
    hooks: HooksConfig;
    systemOne: SystemOneConfig;
  };
  accounts: AccountConfig[];
}

// ---------------------------------------------------------------------------
// Mailbox
// ---------------------------------------------------------------------------

export interface Mailbox {
  name: string;
  path: string;
  specialUse?: string;
  totalMessages: number;
  unseenMessages: number;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

export interface EmailMeta {
  id: string;
  subject: string;
  from: EmailAddress;
  to: EmailAddress[];
  date: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
  labels: string[];
  preview?: string;
  messageId?: string;
}

export interface AttachmentMeta {
  filename: string;
  mimeType: string;
  /**
   * Size in bytes. A base64 part gets its decoded size, estimated from the size the
   * server reports, and sizeIsEstimate is true. Any other part keeps the reported size,
   * which equals its decoded size in 7bit, 8bit and binary and can exceed it in
   * quoted-printable.
   */
  size: number;
  /** True on a base64 part; absent, not false, on the others. */
  sizeIsEstimate?: boolean;
}

/** Input for send_email / save_draft attachments. */
export interface OutgoingAttachment {
  filename?: string;
  path?: string;
  base64?: string;
  contentType?: string;
  emailId?: string;
  mailbox?: string;
}

export interface Email extends EmailMeta {
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  /** Where the sender asks replies to go. Absent when that is the From address. */
  replyTo?: EmailAddress[];
  bodyText?: string;
  bodyHtml?: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  attachments: AttachmentMeta[];
  headers: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface SendResult {
  messageId: string;
  status: 'sent' | 'failed';
  /** False when SMTP succeeded but IMAP APPEND to Sent failed. */
  savedToSent: boolean;
  /** Recipients the server refused while it took the mail for the others. Absent when none. */
  rejected?: string[];
  /** reply_email only: who the reply was addressed to, worked out from the original. */
  recipients?: string[];
  /** send_draft only: false when the mail was sent but the draft could not be removed. */
  draftDeleted?: boolean;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  /**
   * True when imapflow could keep only part of the SEARCH answer (it holds at most 2^24 UIDs),
   * so `total` and the page count describe a partial match set rather than the whole mailbox.
   * The kept UIDs are the lowest ones, which leaves the newest messages out.
   */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Bulk Operations
// ---------------------------------------------------------------------------

export interface BulkResult {
  total: number;
  succeeded: number;
  failed: number;
  errors?: string[];
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

export interface Contact {
  name?: string;
  email: string;
  frequency: number;
  lastSeen: string;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditEntry {
  ts: string;
  tool: string;
  account: string;
  params: Record<string, unknown>;
  result: 'ok' | 'error';
  error?: string;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export interface EmailTemplate {
  name: string;
  description?: string;
  subject: string;
  body: string;
  variables: string[];
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  name: string;
  domains: string[];
  imap: ImapConfig;
  smtp: SmtpConfig;
  notes?: string;
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

export interface CalendarEvent {
  uid: string;
  summary: string;
  description?: string;
  start: string;
  end: string;
  location?: string;
  organizer?: EmailAddress;
  attendees: EmailAddress[];
  status: 'TENTATIVE' | 'CONFIRMED' | 'CANCELLED';
  method?: string;
  recurrence?: string;
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

export interface SenderStat {
  email: string;
  name?: string;
  count: number;
}

export interface DailyVolume {
  date: string;
  count: number;
}

export interface EmailStats {
  period: 'day' | 'week' | 'month';
  dateRange: { from: string; to: string };
  totalReceived: number;
  unreadCount: number;
  flaggedCount: number;
  topSenders: SenderStat[];
  dailyVolume: DailyVolume[];
  hasAttachmentsCount: number;
  avgPerDay: number;
  /** True when imapflow could keep only part of the SEARCH answer, so every count is partial. */
  truncated?: boolean;
}

export interface QuotaInfo {
  usedMb: number;
  totalMb: number;
  percentage: number;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export type LabelStrategyType = 'protonmail' | 'gmail' | 'keyword' | 'unsupported';

export interface LabelInfo {
  name: string;
  path?: string;
  strategy: LabelStrategyType;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

export interface ScheduledEmail {
  id: string;
  account: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  html: boolean;
  sendAt: string;
  createdAt: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  lastError?: string;
  draftMessageId?: string;
  draftMailbox?: string;
  draftUidValidity?: string;
  inReplyTo?: string;
  references?: string[];
  sentAt?: string;
  sentMessageId?: string;
}
