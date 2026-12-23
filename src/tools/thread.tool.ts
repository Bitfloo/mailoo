/**
 * MCP tool: get_thread
 *
 * Reconstructs an email conversation thread using References / In-Reply-To
 * header chains. Returns messages in chronological order (or newest-first).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { delimitUntrusted } from '../safety/untrusted-content.js';
import type ImapService from '../services/imap.service.js';
import { MAX_THREAD_IDS, MAX_THREAD_MESSAGES } from '../services/imap.service.js';
import { applyBodyFormatWithDefaultCap } from '../utils/email-body.js';
import { accountParam } from './schema-helpers.js';

const PARTIAL_THREAD_NOTICE = `⚠️ The thread may be incomplete: the search for its messages stops at ${MAX_THREAD_MESSAGES} messages or ${MAX_THREAD_IDS} Message-IDs.`;

// ---------------------------------------------------------------------------

export default function registerThreadTools(server: McpServer, imapService: ImapService): void {
  server.registerTool(
    'get_thread',
    {
      title: 'Get Email Thread',
      description:
        'Reconstruct a full email conversation thread by following References and In-Reply-To headers. ' +
        'Returns all related messages. Does NOT mark emails as seen. ' +
        'Use format="text" to strip HTML, or format="stripped" to also remove quoted replies. ' +
        'Use newestFirst=true to show the most recent message in full and older messages as header-only summaries. ' +
        'Use get_email first to obtain the message_id.',
      inputSchema: {
        account: accountParam,
        message_id: z.string().describe('Message-ID header value (from get_email)'),
        mailbox: z.string().default('INBOX').describe('Mailbox to search (default: INBOX)'),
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
            'Truncate each message body at this many characters (default: 20000). A hint shows how many characters remain.',
          ),
        newestFirst: z
          .boolean()
          .default(false)
          .describe(
            'When true, shows the newest message in full and older messages as header-only summaries. ' +
              'Ideal for AI triage of long threads where only the latest reply matters.',
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ account, message_id: messageId, mailbox, format, maxLength, newestFirst }) => {
      try {
        const thread = await imapService.getThread(account ?? '', messageId, mailbox);

        if (thread.messageCount === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `No thread found for Message-ID: ${messageId}`,
              },
            ],
          };
        }

        const ordered = newestFirst ? [...thread.messages].reverse() : thread.messages;
        const total = thread.messageCount;

        const participants = thread.participants
          .map((p) => (p.name ? `${p.name} <${p.address}>` : p.address))
          .join(', ');
        const parts: string[] = [
          `🧵 Thread: ${total} message${total === 1 ? '' : 's'}`,
          ...(thread.truncated ? [PARTIAL_THREAD_NOTICE] : []),
          `Thread-ID: ${thread.threadId}`,
          delimitUntrusted(`Participants: ${participants}`),
          '',
        ];

        ordered.forEach((email, idx) => {
          let label: string;
          if (newestFirst) {
            label = idx === 0 ? 'Latest message' : `Message ${total - idx} of ${total} (older)`;
          } else {
            label = `Message ${idx + 1} of ${total}`;
          }

          const from = email.from.name
            ? `${email.from.name} <${email.from.address}>`
            : email.from.address;

          const messageLines = [
            `From: ${from}`,
            `To: ${email.to.map((a) => a.address).join(', ')}`,
            `Date: ${email.date}`,
            `Subject: ${email.subject}`,
          ];
          if (email.attachments.length > 0) {
            messageLines.push(`📎 ${email.attachments.map((a) => a.filename).join(', ')}`);
          }
          if (newestFirst && idx > 0) {
            messageLines.push('(body omitted — use get_email to read this message)');
          } else {
            messageLines.push(
              '',
              applyBodyFormatWithDefaultCap(email.bodyText, email.bodyHtml, format, maxLength),
            );
          }
          parts.push(`--- ${label} ---`);
          parts.push(delimitUntrusted(messageLines.join('\n')));
          parts.push('');
        });

        return {
          content: [{ type: 'text' as const, text: parts.join('\n') }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to get thread: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );
}
