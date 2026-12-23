/**
 * MCP tool: find_email_folder
 *
 * Locates the real mailbox folder(s) containing an email.
 * Essential when working with virtual folders like "All Mail" or "Starred",
 * which don't support IMAP MOVE operations.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { delimitUntrusted } from '../safety/untrusted-content.js';
import type ImapService from '../services/imap.service.js';
import { accountParam, emailIdInputFields, resolveEmailId } from './schema-helpers.js';

export default function registerLocateTools(server: McpServer, imapService: ImapService): void {
  server.registerTool(
    'find_email_folder',
    {
      title: 'Find Email Folder',
      description:
        'Find which real mailbox folder(s) an email belongs to. ' +
        'Required before move_email or delete_email when the email was found in a virtual folder ' +
        '(e.g., "All Mail", "Starred"). Returns each real folder path with the email ID the message has there. ' +
        'Pass both: an email ID is valid only in its own folder.',
      inputSchema: {
        account: accountParam,
        ...emailIdInputFields('Email ID (UID) from list_emails'),
        sourceMailbox: z
          .string()
          .default('INBOX')
          .describe('Mailbox where the email is currently visible (e.g., "All Mail")'),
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
        const { sourceMailbox } = params;
        const { folders, messageId } = await imapService.findEmailFolder(
          account,
          emailId,
          sourceMailbox,
        );

        if (folders.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `No real folder found for email ${emailId}. It may only exist in virtual folders.`,
              },
            ],
          };
        }

        const lines = [
          `📁 Email ${emailId} found in ${folders.length} folder(s):`,
          ...folders.map(({ path, emailIds }) => `  • ${path} — emailId ${emailIds.join(', ')}`),
          '',
          'For move_email or delete_email, pass a folder together with an emailId listed next to it. ' +
            'An ID from another folder can name a different message.',
        ];
        if (messageId) {
          lines.push(delimitUntrusted(`Message-ID: ${messageId}`));
        }

        return {
          content: [{ type: 'text' as const, text: lines.join('\n') }],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to locate email: ${errMsg}`,
            },
          ],
        };
      }
    },
  );
}
