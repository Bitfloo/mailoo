/**
 * MCP Tools: calendar operations
 *
 * - extract_calendar            — parse ICS/iCalendar from email
 * - add_to_calendar             — add email event to local calendar (with confirmation dialog + dedup)
 * - check_calendar_permissions  — check OS calendar/reminders access
 * - list_calendars              — list available local calendars
 * - list_events                 — search/list local calendar events
 * - list_reminders              — search/list reminders from Reminders.app
 * - create_reminder             — create a reminder in macOS Reminders.app from email
 * - analyze_email_for_scheduling — detect events + reminders in email; AI decides what to create
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import audit from '../safety/audit.js';
import { delimitUntrusted } from '../safety/untrusted-content.js';
import type CalendarService from '../services/calendar.service.js';
import { isCancellation, isInvitation, meetingTimes } from '../services/calendar.service.js';
import type ImapService from '../services/imap.service.js';
import {
  LIST_EVENTS_DAYS_AHEAD,
  LIST_EVENTS_DAYS_BACK,
} from '../services/local-calendar.macos-read.js';
import type LocalCalendarService from '../services/local-calendar.service.js';
import type {
  AddEventResult,
  AddEventStatus,
  LocalCalendarEventInput,
  SavedAttachment,
} from '../services/local-calendar.service.js';
import { ADD_EVENT_STATUSES, isSettledAddStatus } from '../services/local-calendar.service.js';
import type RemindersService from '../services/reminders.service.js';
import type { CalendarEvent, Email, EmailAddress } from '../types/index.js';
import prepareCalendarAttachmentDir from '../utils/calendar-attachments.js';
import { buildCalendarNotes } from '../utils/calendar-notes.js';
import { extractConferenceDetails } from '../utils/conference-details.js';
import { extractMeetingUrl } from '../utils/meeting-url.js';
import {
  accountParam,
  emailIdInputFields,
  errorResult,
  resolveEmailId,
  textResult,
} from './schema-helpers.js';

// Keywords that suggest an action item / reminder rather than a calendar event
const REMINDER_KEYWORDS =
  /\b(deadline|due by|respond by|reply by|action required|follow.?up|please review|please send|please confirm|submit by|complete by|return by|RSVP by|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday)|by (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))\b/i;

/**
 * Await one Calendar or Reminders write and append its outcome to the audit log.
 * A cancelled dialog or a duplicate event is an answer, not a failure.
 */
async function auditedSchedulingWrite<T extends { status: AddEventStatus; message: string }>(
  tool: 'add_to_calendar' | 'create_reminder',
  account: string,
  params: Record<string, unknown>,
  writing: Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await writing;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await audit.log(tool, account, params, 'error', errMsg);
    throw err;
  }
  const failed = !isSettledAddStatus(result.status);
  await audit.log(
    tool,
    account,
    { ...params, status: result.status },
    failed ? 'error' : 'ok',
    failed ? result.message : undefined,
  );
  return result;
}

function calendarToolError(action: string, err: unknown) {
  const text = `Failed to ${action}: ${err instanceof Error ? err.message : String(err)}`;
  return errorResult(text);
}

function formatAddress({ name, address }: EmailAddress): string {
  return name ? `${name} <${address}>` : address;
}

function delimitOptional(value: string | undefined): string | undefined {
  return value === undefined ? undefined : delimitUntrusted(value);
}

function schedulingText({ bodyText = '', bodyHtml = '' }: Email) {
  const body = bodyText || bodyHtml;
  return { body, combined: `${bodyText}\n${bodyHtml}`, conference: extractConferenceDetails(body) };
}

function eventFromEmail(
  email: Email,
  source: CalendarEvent | undefined,
  savedAttachments: SavedAttachment[],
  alarmMinutes: number,
): LocalCalendarEventInput {
  const { body, combined, conference = {} } = schedulingText(email);
  const { url, label: urlLabel } = extractMeetingUrl(combined) ?? {};
  const { organizer, attendees = [], location, uid: icsUid } = source ?? {};
  const details = {
    dialIn: conference.dialIn,
    meetingId: conference.meetingId,
    passcode: conference.passcode,
    conferenceProvider: conference.provider,
    savedAttachments,
  };
  const notes = buildCalendarNotes({
    ...details,
    emailFrom: formatAddress(email.from),
    emailSubject: email.subject,
    emailDate: new Date(email.date).toLocaleString('en', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }),
    organizer: organizer && formatAddress(organizer),
    attendees: attendees.map(formatAddress),
    meetingUrl: url,
    meetingUrlLabel: urlLabel,
    bodyExcerpt: body,
  });

  const { start, end } = meetingTimes(email.date, source);
  return {
    ...details,
    title: email.subject,
    start,
    end,
    location,
    notes,
    url,
    urlLabel,
    alarmMinutes,
    attendeeCount: attendees.length,
    icsUid,
  };
}

function addEventDetails(
  result: AddEventResult,
  event: LocalCalendarEventInput,
  source: CalendarEvent | undefined,
): Record<string, unknown> {
  const details: Record<string, unknown> = { status: result.status, message: result.message };
  if (source && isCancellation(source)) {
    details.note =
      'The invitation in this email is a cancellation: the organizer called this meeting off.';
  }
  if (result.status === 'duplicate') {
    details.duplicate = result.duplicate && {
      ...result.duplicate,
      // An accepted invitation keeps the UID its sender chose.
      eventId: delimitUntrusted(result.duplicate.eventId),
    };
    details.hint = 'Event already exists. Update the existing event.';
  }
  if (result.status === 'added') {
    const attachments = event.savedAttachments ?? [];
    details.event = {
      title: delimitUntrusted(event.title),
      start: event.start.toISOString(),
      end: event.end.toISOString(),
      location: delimitOptional(event.location),
      calendar: result.calendarName,
      meetingUrl: delimitOptional(event.url),
      dialIn: delimitOptional(event.dialIn),
      meetingId: delimitOptional(event.meetingId),
      attachmentsSaved: attachments.length,
      attachments: attachments.map(({ filename, size, localPath }) => ({
        filename: delimitUntrusted(filename),
        size,
        localPath,
      })),
    };
  }
  return details;
}

function detectEvent(email: Email, events: CalendarEvent[], combined: string) {
  const invite = events.find(isInvitation);
  if (invite) {
    return {
      source: 'ics_attachment',
      confidence: 'high',
      title: delimitUntrusted(invite.summary),
      start: invite.start,
      end: invite.end,
      location: delimitOptional(invite.location),
      uid: delimitUntrusted(invite.uid),
      organizer: delimitOptional(invite.organizer?.address),
      attendees: invite.attendees.map((a) => delimitUntrusted(a.address)),
    };
  }

  // A cancellation or a reply often quotes the original meeting URL.
  if (events.length > 0) return null;
  const meeting = extractMeetingUrl(combined);
  if (!meeting) return null;
  return {
    source: 'meeting_url',
    confidence: 'medium',
    title: delimitUntrusted(email.subject),
    start: email.date,
    end: meetingTimes(email.date).end.toISOString(),
    meetingUrl: delimitUntrusted(meeting.url),
    provider: delimitUntrusted(meeting.label),
  };
}

function schedulingRecommendation(hasEvent: boolean, hasReminder: boolean): string {
  if (hasEvent) return hasReminder ? 'both' : 'event';
  return hasReminder ? 'reminder' : 'none';
}

function schedulingSuggestions(email: Email, events: CalendarEvent[], alreadyProcessed: boolean) {
  const { body, combined, conference } = schedulingText(email);
  const detectedEvent = detectEvent(email, events, combined);
  const reminderMatch = REMINDER_KEYWORDS.exec(combined);
  const detectedReminder = reminderMatch
    ? {
        confidence: 'medium',
        keyword: delimitUntrusted(reminderMatch[0]),
        title: delimitUntrusted(email.subject),
        suggestedNotes: delimitUntrusted(
          `From: ${email.from.address}\n\n${body.substring(0, 300)}`,
        ),
      }
    : null;

  const hasEvent = detectedEvent !== null;
  const hasReminder = detectedReminder !== null;
  return {
    recommendation: schedulingRecommendation(hasEvent, hasReminder),
    detectedEvent,
    detectedReminder,
    conferenceDetails: conference
      ? {
          dialIn: delimitOptional(conference.dialIn),
          meetingId: delimitOptional(conference.meetingId),
          passcode: delimitOptional(conference.passcode),
          provider: delimitOptional(conference.provider),
        }
      : null,
    availableActions: {
      add_to_calendar: hasEvent,
      create_reminder: hasReminder,
    },
    instructions: [
      detectedEvent
        ? 'Call add_to_calendar with the same account, mailbox and email ID to add the event.'
        : null,
      detectedReminder
        ? 'Call create_reminder with the same account, mailbox and email ID to add the reminder.'
        : null,
      alreadyProcessed
        ? '\u26A0\uFE0F This email was already auto-processed once by the hook system. You are explicitly choosing to process it again.'
        : null,
    ].filter(Boolean),
  };
}

function registerCalendarGroup(
  group: 'read' | 'write',
  server: McpServer,
  imapService: ImapService,
  calendarService: CalendarService,
  localCalendarService: LocalCalendarService,
  remindersService: RemindersService,
): void {
  if (group === 'read') {
    // ---------------------------------------------------------------------------
    // extract_calendar
    // ---------------------------------------------------------------------------

    server.registerTool(
      'extract_calendar',
      {
        title: 'Extract Calendar Events',
        description:
          'Extract calendar events (ICS/iCalendar) from an email. Returns structured event data including time, location, attendees, and status.',
        inputSchema: {
          account: accountParam,
          ...emailIdInputFields('Email UID'),
          mailbox: z.string().default('INBOX').describe('Mailbox path (default: INBOX)'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (params) => {
        try {
          const account = params.account ?? '';
          const emailId = resolveEmailId(params);
          const { mailbox } = params;
          const email = await imapService.getEmail(account, emailId, mailbox);
          const icsContents = await imapService.getCalendarParts(account, mailbox, emailId);

          if (icsContents.length === 0) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: [
                    delimitUntrusted(
                      JSON.stringify(
                        { email_subject: email.subject, events: [], count: 0 },
                        null,
                        2,
                      ),
                    ),
                    'No calendar/ICS content found in this email',
                  ].join('\n'),
                },
              ],
            };
          }

          const events = calendarService.extractFromParts(icsContents);

          return {
            content: [
              {
                type: 'text' as const,
                text: delimitUntrusted(
                  JSON.stringify(
                    { email_subject: email.subject, events, count: events.length },
                    null,
                    2,
                  ),
                ),
              },
            ],
          };
        } catch (err) {
          return calendarToolError('extract calendar events', err);
        }
      },
    );
  }

  if (group === 'write') {
    // ---------------------------------------------------------------------------
    // add_to_calendar
    // ---------------------------------------------------------------------------

    server.registerTool(
      'add_to_calendar',
      {
        title: 'Add Email to Calendar',
        description: [
          'Add an email event to the local calendar (macOS Calendar.app / Linux via xdg-open).',
          'Automatically extracts event data from the email: ICS attachments, meeting URL (Zoom/Teams/Meet),',
          'conference dial-in / ID / passcode, attendees, and email body excerpt.',
          'All relevant email attachments (PDFs, docs, etc.) are saved locally and linked in the event notes.',
          'A native confirmation dialog is shown on macOS before the event is written.',
          `Returns one of: ${ADD_EVENT_STATUSES.join(' | ')}.`,
        ].join(' '),
        inputSchema: {
          account: accountParam,
          ...emailIdInputFields('Email UID'),
          mailbox: z.string().default('INBOX').describe('Mailbox path (default: INBOX)'),
          calendar_name: z
            .string()
            .optional()
            .describe('Target calendar name (empty = default calendar)'),
          alarm_minutes: z
            .number()
            .int()
            .min(0)
            .max(1440)
            .default(15)
            .describe('Minutes before event to show an alert (default: 15)'),
          save_attachments: z
            .boolean()
            .default(true)
            .describe('Save non-ICS email attachments locally and link them in the event notes'),
          confirm: z
            .boolean()
            .default(true)
            .describe('Show native confirmation dialog before adding (default: true)'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (params) => {
        try {
          const account = params.account ?? '';
          const emailId = resolveEmailId(params);
          const { mailbox, calendar_name: calendarName, confirm } = params;
          const email = await imapService.getEmail(account, emailId, mailbox);
          const parts = await imapService.getCalendarParts(account, mailbox, emailId);
          const events = parts.length > 0 ? calendarService.extractFromParts(parts) : [];
          const source = events.find(isInvitation) ?? events[0];

          // Save before confirmation so the dialog can show the filenames.
          let savedAttachments: SavedAttachment[] = [];
          if (params.save_attachments && email.attachments.length > 0) {
            const destDir = await prepareCalendarAttachmentDir(
              imapService.resolveAccountName(account),
              emailId,
              mailbox,
            );
            savedAttachments = await imapService.saveEmailAttachments(
              account,
              emailId,
              mailbox,
              destDir,
            );
          }

          const event = eventFromEmail(email, source, savedAttachments, params.alarm_minutes);
          const auditParams = {
            email_id: emailId,
            mailbox,
            calendar_name: calendarName,
            attachments_saved: savedAttachments.length,
          };
          const result = await auditedSchedulingWrite(
            'add_to_calendar',
            account,
            auditParams,
            localCalendarService.addEvent(event, calendarName, { confirm }),
          );
          const details = addEventDetails(result, event, source);
          return textResult(JSON.stringify(details, null, 2));
        } catch (err) {
          return calendarToolError('add event to calendar', err);
        }
      },
    );
  }

  if (group === 'read') {
    // ---------------------------------------------------------------------------
    // check_calendar_permissions
    // ---------------------------------------------------------------------------

    server.registerTool(
      'check_calendar_permissions',
      {
        title: 'Check Calendar Permissions',
        description: [
          'Check whether the local calendar is accessible.',
          'On macOS, verifies Calendar.app access (requires Privacy & Security → Calendars permission).',
          'Returns granted status and step-by-step setup instructions if access is denied.',
        ].join(' '),
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        try {
          const [calResult, remResult] = await Promise.all([
            localCalendarService.checkPermissions(),
            remindersService.checkPermissions(),
          ]);
          const lines = [
            '--- Calendar.app ---',
            `Platform: ${calResult.platform}`,
            `Access granted: ${calResult.granted ? '✅ Yes' : '❌ No'}`,
          ];
          if (!calResult.granted && calResult.instructions.length > 0) {
            lines.push('', 'Setup instructions:');
            calResult.instructions.forEach((line, i) => {
              lines.push(`  ${i === 0 ? '' : `${i}. `}${line}`);
            });
          }
          lines.push('', '--- Reminders.app ---');
          lines.push(`Access granted: ${remResult.granted ? '✅ Yes' : '❌ No'}`);
          if (!remResult.granted && remResult.instructions.length > 0) {
            lines.push('', 'Setup instructions:');
            remResult.instructions.forEach((line, i) => {
              lines.push(`  ${i === 0 ? '' : `${i}. `}${line}`);
            });
          }
          return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
        } catch (err) {
          return calendarToolError('check calendar permissions', err);
        }
      },
    );

    // ---------------------------------------------------------------------------
    // list_calendars
    // ---------------------------------------------------------------------------

    server.registerTool(
      'list_calendars',
      {
        title: 'List Calendars',
        description: [
          'List all available local calendars (macOS Calendar.app / Linux default).',
          'Use the returned calendar names with add_to_calendar to target a specific calendar.',
        ].join(' '),
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        try {
          const calendars = await localCalendarService.listCalendars();
          if (calendars.length === 0) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: 'No calendars found. Run check_calendar_permissions to verify access.',
                },
              ],
            };
          }
          const lines = [`Found ${calendars.length} calendar(s):`, ''];
          calendars.forEach((c, i) => {
            lines.push(`  ${i + 1}. ${c.name} (id: ${c.id})`);
          });
          return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
        } catch (err) {
          return calendarToolError('list calendars', err);
        }
      },
    );

    // ---------------------------------------------------------------------------
    // list_events
    // ---------------------------------------------------------------------------

    server.registerTool(
      'list_events',
      {
        title: 'List Calendar Events',
        description: [
          'List local calendar events with optional filters.',
          'Search by title, date range, or calendar name.',
          'Use to check for existing events before creating new ones, or to verify a recently added event.',
          'Returns event id, title, start/end time, location, and calendar name.',
        ].join(' '),
        inputSchema: {
          title: z
            .string()
            .optional()
            .describe('Filter events whose title contains this text (case-insensitive)'),
          from: z
            .string()
            .optional()
            .describe(
              `Show events on or after this date (ISO 8601, e.g. 2026-02-19). Defaults to ${LIST_EVENTS_DAYS_BACK} days ago.`,
            ),
          to: z
            .string()
            .optional()
            .describe(
              `Show events on or before this date (ISO 8601, e.g. 2026-02-28). Defaults to ${LIST_EVENTS_DAYS_AHEAD} days from now.`,
            ),
          calendar_name: z.string().optional().describe('Restrict to a specific calendar by name'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .describe('Maximum number of results (default: 20)'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ title, from, to, calendar_name: calendarName, limit }) => {
        try {
          const events = await localCalendarService.listEvents({
            title,
            from,
            to,
            calendarName,
            limit,
          });

          if (events.length === 0) {
            const filterDesc = title ? ` matching "${title}"` : '';
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `No events found${filterDesc}. Try adjusting the date range or title filter.`,
                },
              ],
            };
          }

          const lines: string[] = [];
          events.forEach((ev, i) => {
            const loc = ev.location ? ` \uD83D\uDCCD ${ev.location}` : '';
            lines.push(
              `  ${i + 1}. ${ev.title}`,
              `     \uD83D\uDD50 ${ev.start} \u2013 ${ev.end}`,
              `     \uD83D\uDCC6 ${ev.calendar}${loc}`,
              `     ID: ${ev.id}`,
              '',
            );
          });
          // Titles, locations and ids come from mail: Mailoo adds events under the mail's subject,
          // and an accepted invitation carries what its sender wrote.
          const text = `\uD83D\uDCC5 Found ${events.length} event(s):\n\n${delimitUntrusted(lines.join('\n'))}`;

          return { content: [{ type: 'text' as const, text }] };
        } catch (err) {
          return calendarToolError('list calendar events', err);
        }
      },
    );

    // ---------------------------------------------------------------------------
    // list_reminders
    // ---------------------------------------------------------------------------

    server.registerTool(
      'list_reminders',
      {
        title: 'List Reminders',
        description: [
          'List reminders from macOS Reminders.app with optional filters.',
          'Search by title or list name. By default only shows incomplete reminders.',
          'Use to check for existing reminders before creating new ones, or to verify a recently added reminder.',
          'Returns reminder id, title, due date, completion status, priority, and list name.',
        ].join(' '),
        inputSchema: {
          title: z
            .string()
            .optional()
            .describe('Filter reminders whose title contains this text (case-insensitive)'),
          list_name: z
            .string()
            .optional()
            .describe('Restrict to a specific Reminders list by name'),
          include_completed: z
            .boolean()
            .default(false)
            .describe('Include completed reminders (default: false)'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .describe('Maximum number of results (default: 20)'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ title, list_name: listName, include_completed: includeCompleted, limit }) => {
        try {
          const reminders = await remindersService.listReminders({
            title,
            listName,
            includeCompleted,
            limit,
          });

          if (reminders.length === 0) {
            const filterDesc = title ? ` matching "${title}"` : '';
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `No reminders found${filterDesc}. Try adjusting the title filter or set include_completed=true.`,
                },
              ],
            };
          }

          const lines: string[] = [];
          reminders.forEach((r, i) => {
            const status = r.completed ? '\u2705' : '\u2B1C';
            const due = r.dueDate ? ` \uD83D\uDD50 ${r.dueDate}` : '';
            const priority = r.priority !== 'none' ? ` \u26A0\uFE0F ${r.priority}` : '';
            lines.push(
              `  ${i + 1}. ${status} ${r.title}`,
              `     \uD83D\uDCCB ${r.list}${due}${priority}`,
              `     ID: ${r.id}`,
              '',
            );
          });
          // Mailoo adds reminders under the mail's subject.
          const text = `\uD83D\uDD14 Found ${reminders.length} reminder(s):\n\n${delimitUntrusted(lines.join('\n'))}`;

          return { content: [{ type: 'text' as const, text }] };
        } catch (err) {
          return calendarToolError('list reminders', err);
        }
      },
    );
  }

  if (group === 'write') {
    // ---------------------------------------------------------------------------
    // create_reminder
    // ---------------------------------------------------------------------------

    server.registerTool(
      'create_reminder',
      {
        title: 'Create Reminder',
        description: [
          'Create a reminder in macOS Reminders.app from an email.',
          'Shows a native confirmation dialog before adding.',
          'Use for action items, deadlines, and follow-up tasks extracted from emails.',
          'Use analyze_email_for_scheduling first to let the AI decide if a reminder is appropriate.',
        ].join(' '),
        inputSchema: {
          account: accountParam,
          ...emailIdInputFields('Email ID from list_emails or get_email'),
          mailbox: z.string().default('INBOX').describe('Mailbox containing the email'),
          title: z.string().optional().describe('Reminder title (defaults to email subject)'),
          notes: z
            .string()
            .optional()
            .describe('Reminder body/notes (defaults to auto-built from email)'),
          due_date: z
            .string()
            .optional()
            .describe('ISO 8601 due date (e.g. 2026-02-20T10:00:00). Leave empty for no due date.'),
          priority: z
            .enum(['none', 'low', 'medium', 'high'])
            .default('none')
            .describe('Reminder priority'),
          list_name: z
            .string()
            .optional()
            .describe('Reminders list name (default list if omitted)'),
          confirm: z
            .boolean()
            .default(true)
            .describe('Show native confirmation dialog before adding (default: true)'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (params) => {
        try {
          const account = params.account ?? '';
          const emailId = resolveEmailId(params);
          const {
            mailbox,
            title,
            notes,
            due_date: dueDate,
            priority,
            list_name: listName,
            confirm,
          } = params;
          const email = await imapService.getEmail(account, emailId, mailbox);
          const bodyText = email.bodyText ?? '';
          const bodyHtml = email.bodyHtml ?? '';

          const reminderTitle = title ?? email.subject;
          const from = formatAddress(email.from);
          const snippet = (bodyText !== '' ? bodyText : bodyHtml).substring(0, 400).trim();
          const reminderNotes =
            notes ??
            [`\uD83D\uDCE7 From: ${from}`, `\uD83D\uDCCC Subject: ${email.subject}`, '', snippet]
              .filter(Boolean)
              .join('\n');

          const auditParams = { email_id: emailId, mailbox, list_name: listName };
          const result = await auditedSchedulingWrite(
            'create_reminder',
            account,
            auditParams,
            remindersService.addReminder(
              {
                title: reminderTitle,
                notes: reminderNotes,
                dueDate,
                priority,
                listName,
              },
              { confirm },
            ),
          );

          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          };
        } catch (err) {
          return calendarToolError('create reminder', err);
        }
      },
    );
  }

  if (group === 'read') {
    // ---------------------------------------------------------------------------
    // analyze_email_for_scheduling
    // ---------------------------------------------------------------------------

    server.registerTool(
      'analyze_email_for_scheduling',
      {
        title: 'Analyze Email for Scheduling',
        description: [
          'Analyze an email to detect calendar events and/or reminder-worthy content.',
          'Returns structured analysis so the AI can decide whether to call add_to_calendar,',
          'create_reminder, both, or neither.',
          'Use this as the first step before creating any scheduling resource.',
        ].join(' '),
        inputSchema: {
          account: accountParam,
          ...emailIdInputFields('Email ID from list_emails or get_email'),
          mailbox: z.string().default('INBOX').describe('Mailbox containing the email'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (params) => {
        try {
          const account = params.account ?? '';
          const emailId = resolveEmailId(params);
          const { mailbox } = params;
          const email = await imapService.getEmail(account, emailId, mailbox);
          const parts = await imapService.getCalendarParts(account, mailbox, emailId);
          const events = calendarService.extractFromParts(parts);
          const { calendarProcessedEntry } = await import('../utils/calendar-state.js');
          // Hooks store the configured account name; this argument may be empty or an address.
          const processedEntry = await calendarProcessedEntry(
            imapService.resolveAccountName(account),
            emailId,
            mailbox,
            { messageId: email.messageId },
          );
          const alreadyProcessed = processedEntry !== undefined;

          const analysis = {
            emailId,
            subject: delimitUntrusted(email.subject),
            from: delimitUntrusted(email.from.address),
            date: email.date,
            attachmentCount: email.attachments.length,
            alreadyAutoProcessed: alreadyProcessed,
            autoProcessedEntry: processedEntry
              ? {
                  action: processedEntry.action,
                  processedAt: processedEntry.processedAt,
                  // The title is the subject of the mail.
                  title: delimitOptional(processedEntry.title),
                }
              : null,
            ...schedulingSuggestions(email, events, alreadyProcessed),
          };

          return {
            content: [{ type: 'text' as const, text: JSON.stringify(analysis, null, 2) }],
          };
        } catch (err) {
          return calendarToolError('analyze email for scheduling', err);
        }
      },
    );
  }
}

export function registerCalendarReadTools(
  server: McpServer,
  imapService: ImapService,
  calendarService: CalendarService,
  localCalendarService: LocalCalendarService,
  remindersService: RemindersService,
): void {
  registerCalendarGroup(
    'read',
    server,
    imapService,
    calendarService,
    localCalendarService,
    remindersService,
  );
}

export function registerCalendarWriteTools(
  server: McpServer,
  imapService: ImapService,
  calendarService: CalendarService,
  localCalendarService: LocalCalendarService,
  remindersService: RemindersService,
): void {
  registerCalendarGroup(
    'write',
    server,
    imapService,
    calendarService,
    localCalendarService,
    remindersService,
  );
}
