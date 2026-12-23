/**
 * MCP tools: list_emails, get_email, get_emails, get_email_status, search_emails
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { delimitUntrusted } from '../safety/untrusted-content.js';
import type ImapService from '../services/imap.service.js';
import type { Email, EmailMeta } from '../types/index.js';
import { applyBodyFormatWithDefaultCap } from '../utils/email-body.js';
import formatSize from '../utils/format-size.js';
import {
  accountParam,
  attachmentFilterFields,
  emailIdInputFields,
  idArraySchema,
  normalizeStringIds,
  PARTIAL_LIST_NOTICE,
  resolveEmailId,
  resolveHasAttachment,
} from './schema-helpers.js';

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatEmailMeta(email: EmailMeta): string {
  const flags = [
    email.seen ? '' : '🔵',
    email.flagged ? '⭐' : '',
    email.answered ? '↩️' : '',
    email.hasAttachments ? '📎' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const from = email.from.name ? `${email.from.name} <${email.from.address}>` : email.from.address;
  const labelStr = email.labels.length > 0 ? `\n  🏷️ ${email.labels.join(', ')}` : '';

  // Callers fence the joined page once. A fence on every row repeats the markers.
  const preview = email.preview ? `\n  ${email.preview}` : '';
  return `[${email.id}] ${flags} ${email.subject}\n  From: ${from} | ${email.date}${labelStr}${preview}`;
}

/** Renders the current read/flag/label state as a concise status line. */
function formatEmailStatus(email: Pick<Email, 'seen' | 'flagged' | 'answered' | 'labels'>): string {
  const parts: string[] = [email.seen ? '✓ Read' : '🔵 Unread'];
  if (email.flagged) parts.push('⭐ Flagged');
  if (email.answered) parts.push('↩️ Replied');
  const labelStr = email.labels.length > 0 ? ` · 🏷️ ${email.labels.join(', ')}` : '';
  return `${parts.join(' · ')}${labelStr}`;
}

// ---------------------------------------------------------------------------

export default function registerEmailsTools(
  server: McpServer,
  imapService: ImapService,
  readOnly: boolean,
): void {
  // ---------------------------------------------------------------------------
  // list_emails
  // ---------------------------------------------------------------------------
  server.registerTool(
    'list_emails',
    {
      title: 'List Emails',
      description:
        'List emails in a mailbox with optional filters. Returns paginated results with metadata ' +
        '(read/unread 🔵, flagged ⭐, replied ↩️, attachments 📎, labels 🏷️). ' +
        'Use get_email to fetch full body content. ' +
        'ProtonMail note: labels are represented as IMAP folders — use list_labels to discover them, ' +
        'then list_emails with mailbox="Labels/X" to find labeled emails.',
      inputSchema: {
        account: accountParam,
        mailbox: z.string().default('INBOX').describe('Mailbox path (default: INBOX)'),
        page: z.number().int().min(1).default(1).describe('Page number'),
        pageSize: z.number().int().min(1).max(100).default(20).describe('Results per page'),
        since: z.string().optional().describe('Show emails after this date (ISO 8601)'),
        before: z.string().optional().describe('Show emails before this date (ISO 8601)'),
        from: z.string().optional().describe('Filter by sender address or name'),
        subject: z.string().optional().describe('Filter by subject keyword'),
        seen: z.boolean().optional().describe('Filter: true=read only, false=unread only'),
        flagged: z.boolean().optional().describe('Filter: true=flagged only, false=unflagged only'),
        ...attachmentFilterFields,
        answered: z.boolean().optional().describe('Filter: true=replied, false=not yet replied'),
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
        const result = await imapService.listEmails(params.account ?? '', {
          mailbox: params.mailbox,
          page: params.page,
          pageSize: params.pageSize,
          since: params.since,
          before: params.before,
          from: params.from,
          subject: params.subject,
          seen: params.seen,
          flagged: params.flagged,
          hasAttachment: resolveHasAttachment(params),
          answered: params.answered,
        });

        if (result.items.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                // A capped answer can leave the requested page empty even though messages matched.
                text: `No emails found matching the criteria.${result.truncated ? `\n\n${PARTIAL_LIST_NOTICE}` : ''}`,
              },
            ],
          };
        }

        const header =
          `📬 [${params.mailbox}] ${result.total} emails ` +
          `(page ${result.page}/${Math.ceil(result.total / result.pageSize)})` +
          `${result.hasMore ? ' — more pages available' : ''}\n`;
        // A capped SEARCH answer makes `total` a floor rather than a count.
        const partial = result.truncated ? `\n${PARTIAL_LIST_NOTICE}\n` : '';
        const emails = delimitUntrusted(result.items.map(formatEmailMeta).join('\n\n'));

        return {
          content: [{ type: 'text' as const, text: `${header}${partial}\n${emails}` }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to list emails: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // get_email
  // ---------------------------------------------------------------------------
  server.registerTool(
    'get_email',
    {
      title: 'Get Email',
      description:
        'Get the full content of a specific email by ID. ' +
        'Does NOT mark the email as seen (uses IMAP BODY.PEEK — non-destructive). ' +
        'Use format="text" to strip HTML, or format="stripped" to also remove quoted replies and signatures. ' +
        'Use maxLength to cap the body size for large emails. ' +
        'Set markRead=true only when you want to explicitly mark the email as read.',
      inputSchema: {
        account: accountParam,
        ...emailIdInputFields('Email ID from list_emails or search_emails'),
        mailbox: z.string().default('INBOX').describe('Mailbox path (default: INBOX)'),
        format: z
          .enum(['full', 'text', 'stripped'])
          .default('text')
          .describe(
            'Body format: text=plain text (strips HTML, default), full=HTML-safe body (the plain part with & < > escaped, else the HTML part without scripts, styles, event handlers or remote loads), stripped=plain text without quoted replies or signatures',
          ),
        maxLength: z
          .number()
          .int()
          .min(100)
          .optional()
          .describe(
            'Truncate body at this many characters (default: 20000). A hint shows how many characters remain.',
          ),
        markRead: z
          .boolean()
          .default(false)
          .describe(
            'Explicitly mark the email as read after fetching (default: false — reading is non-destructive by default)',
          ),
      },
      annotations: {
        // Writable servers can set \Seen. read_only ignores markRead, so the hint matches that server.
        readOnlyHint: readOnly,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const account = params.account ?? '';
        const emailId = resolveEmailId(params);
        const { mailbox, format, maxLength, markRead } = params;
        const email = await imapService.getEmail(account, emailId, mailbox);

        const parts: string[] = [
          `📧 ${email.subject}`,
          `Status: ${formatEmailStatus(email)}`,
          `From:   ${email.from.name ? `${email.from.name} <${email.from.address}>` : email.from.address}`,
          `To:     ${email.to.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ')}`,
        ];

        if (email.cc?.length) {
          parts.push(`CC:     ${email.cc.map((a) => a.address).join(', ')}`);
        }
        // reply_email answers this address, not From, and the sender chose it.
        if (email.replyTo) {
          parts.push(`Reply-To: ${email.replyTo.map((a) => a.address).join(', ')}`);
        }

        parts.push(`Date:   ${email.date}`);
        parts.push(`ID:     ${email.messageId}`);

        if (email.inReplyTo) {
          parts.push(`Reply:  ${email.inReplyTo}`);
        }

        if (email.attachments.length > 0) {
          parts.push(
            `📎 Attachments: ${email.attachments.map((a) => `${a.filename} (${a.mimeType}, ${a.sizeIsEstimate ? '~' : ''}${formatSize(a.size)})`).join(', ')}`,
          );
        }

        parts.push('', '--- Body ---', '');
        parts.push(
          applyBodyFormatWithDefaultCap(email.bodyText, email.bodyHtml, format, maxLength),
        );

        if (markRead && !readOnly) {
          await imapService.setFlags(account, emailId, mailbox, 'read');
        }

        return {
          content: [{ type: 'text' as const, text: delimitUntrusted(parts.join('\n')) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to get email: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // get_emails  (batch content fetch)
  // ---------------------------------------------------------------------------
  server.registerTool(
    'get_emails',
    {
      title: 'Get Emails',
      description:
        'Fetch the full content of multiple emails in a single call (max 20). ' +
        'More efficient than calling get_email repeatedly when triaging or summarising several emails. ' +
        'Does NOT mark emails as seen. ' +
        'Defaults to format="text" (HTML stripped) for compact, AI-friendly output.',
      inputSchema: {
        account: accountParam,
        ids: idArraySchema(
          20,
          'Email IDs to fetch (max 20). Obtain IDs from list_emails or search_emails.',
        ),
        mailbox: z.string().default('INBOX').describe('Mailbox path (default: INBOX)'),
        format: z
          .enum(['full', 'text', 'stripped'])
          .default('text')
          .describe(
            'Body format (default: text — strips HTML for efficient AI reading). Use stripped to also remove quoted replies.',
          ),
        maxLength: z
          .number()
          .int()
          .min(100)
          .optional()
          .describe('Truncate each email body at this many characters (default: 20000).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ account, ids, mailbox, format, maxLength }) => {
      const results: string[] = [];
      const errors: string[] = [];
      let normalizedIds: string[];
      try {
        normalizedIds = normalizeStringIds(ids);
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to get emails: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }

      const settled = await Promise.allSettled(
        normalizedIds.map(async (emailId) => imapService.getEmail(account ?? '', emailId, mailbox)),
      );

      settled.forEach((outcome, i) => {
        const emailId = normalizedIds[i];
        if (outcome.status === 'fulfilled') {
          const email = outcome.value;
          const from = email.from.name
            ? `${email.from.name} <${email.from.address}>`
            : email.from.address;
          const body = applyBodyFormatWithDefaultCap(
            email.bodyText,
            email.bodyHtml,
            format,
            maxLength,
          );
          const attachLine =
            email.attachments.length > 0
              ? `📎 ${email.attachments.map((a) => a.filename).join(', ')}`
              : '';

          results.push(
            delimitUntrusted(
              [
                `━━━ [${emailId}] ${email.subject}`,
                `Status: ${formatEmailStatus(email)}`,
                `From:   ${from}`,
                email.replyTo ? `Reply-To: ${email.replyTo.map((a) => a.address).join(', ')}` : '',
                `Date:   ${email.date}`,
                attachLine,
                '',
                body,
              ]
                .filter((l) => l !== '')
                .join('\n'),
            ),
          );
        } else {
          const err = outcome.reason as unknown;
          errors.push(`[${emailId}] Error: ${err instanceof Error ? err.message : String(err)}`);
        }
      });

      const errSuffix = errors.length > 0 ? `, ${errors.length} error(s)` : '';
      const summary = `📬 [${mailbox}] ${results.length} email(s) fetched${errSuffix}`;

      const parts: string[] = [summary, '', ...results];
      if (errors.length > 0) {
        parts.push('', '--- Errors ---', ...errors);
      }

      return {
        ...(results.length === 0 ? { isError: true as const } : {}),
        content: [{ type: 'text' as const, text: parts.join('\n') }],
      };
    },
  );

  // ---------------------------------------------------------------------------
  // get_email_status  (lightweight flag/label check — no body fetch)
  // ---------------------------------------------------------------------------
  server.registerTool(
    'get_email_status',
    {
      title: 'Get Email Status',
      description:
        'Get the current read/flag/label state of an email without fetching its body. ' +
        'Much cheaper than get_email when you only need to check whether an email is unread, ' +
        'flagged, or which labels it has. ' +
        'Also useful to confirm the result of a mark_email call. ' +
        'Does NOT mark the email as seen.',
      inputSchema: {
        account: accountParam,
        ...emailIdInputFields('Email ID from list_emails or search_emails'),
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
        const emailId = resolveEmailId(params);
        const { mailbox } = params;
        const flags = await imapService.getEmailFlags(params.account ?? '', emailId, mailbox);

        const statusParts: string[] = [flags.seen ? '✓ Read' : '🔵 Unread'];
        if (flags.flagged) statusParts.push('⭐ Flagged');
        if (flags.answered) statusParts.push('↩️ Replied');

        const lines = [
          `📊 Email Status`,
          `ID:      ${emailId} | Mailbox: ${mailbox}`,
          `Subject: ${flags.subject}`,
          `From:    ${flags.from}`,
          `Date:    ${flags.date}`,
          `Status:  ${statusParts.join(' · ')}`,
          `Labels:  ${flags.labels.length > 0 ? flags.labels.join(', ') : '(none)'}`,
        ];

        return {
          content: [{ type: 'text' as const, text: delimitUntrusted(lines.join('\n')) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to get email status: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // search_emails
  // ---------------------------------------------------------------------------
  server.registerTool(
    'search_emails',
    {
      title: 'Search Emails',
      description:
        'Search emails by keyword across subject, sender, and body. ' +
        'Omit query (or pass an empty string) to use it as a pure filter — e.g. find all emails ' +
        'with attachments from a specific recipient without a keyword. ' +
        'Supports additional filters for recipient, attachments, size, and reply status.',
      inputSchema: {
        account: accountParam,
        query: z
          .string()
          .optional()
          .default('')
          .describe('Search keyword (omit or leave empty to use filters only)'),
        mailbox: z.string().default('INBOX').describe('Mailbox path (default: INBOX)'),
        page: z.number().int().min(1).default(1).describe('Page number'),
        pageSize: z.number().int().min(1).max(100).default(20).describe('Results per page'),
        to: z.string().optional().describe('Filter by recipient address'),
        ...attachmentFilterFields,
        larger_than: z.number().optional().describe('Minimum email size in KB'),
        smaller_than: z.number().optional().describe('Maximum email size in KB'),
        answered: z.boolean().optional().describe('Filter: true=replied, false=not replied'),
        since: z.string().optional().describe('Only emails after this date (ISO 8601)'),
        before: z.string().optional().describe('Only emails before this date (ISO 8601)'),
        start_date: z.string().optional().describe('Alias of since (ISO 8601 range start)'),
        end_date: z.string().optional().describe('Alias of before (ISO 8601 range end)'),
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
        const result = await imapService.searchEmails(params.account ?? '', params.query ?? '', {
          mailbox: params.mailbox,
          page: params.page,
          pageSize: params.pageSize,
          to: params.to,
          hasAttachment: resolveHasAttachment(params),
          largerThan: params.larger_than,
          smallerThan: params.smaller_than,
          answered: params.answered,
          since: params.since ?? params.start_date,
          before: params.before ?? params.end_date,
        });

        if (result.items.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                // A capped answer can leave the requested page empty even though messages matched.
                text: `${params.query ? `No emails found matching "${params.query}".` : 'No emails found matching the specified filters.'}${result.truncated ? `\n\n${PARTIAL_LIST_NOTICE}` : ''}`,
              },
            ],
          };
        }

        const queryLabel = params.query ? `"${params.query}"` : 'filters';
        const header =
          `🔍 [${params.mailbox}] ${result.total} result(s) for ${queryLabel} ` +
          `(page ${result.page}/${Math.ceil(result.total / result.pageSize)})\n`;
        // A capped SEARCH answer makes `total` a floor rather than a count.
        const partial = result.truncated ? `\n${PARTIAL_LIST_NOTICE}\n` : '';
        const emails = delimitUntrusted(result.items.map(formatEmailMeta).join('\n\n'));

        return {
          content: [{ type: 'text' as const, text: `${header}${partial}\n${emails}` }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to search emails: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );
}
