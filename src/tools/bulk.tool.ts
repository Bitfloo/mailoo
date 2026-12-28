/**
 * MCP tool: bulk_action — batch operations on multiple emails.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import audit from '../safety/audit.js';
import { bulkUidSet, sanitizeMailboxName } from '../safety/validation.js';
import type ImapService from '../services/imap.service.js';
import type { BulkResult } from '../types/index.js';
import {
  accountParam,
  dryRunParam,
  idArraySchema,
  structuredToolResult,
} from './schema-helpers.js';

const bulkInput = {
  account: accountParam,
  mailbox: z.string().default('INBOX').describe('Source mailbox containing the emails'),
  action: z
    .enum(['mark_read', 'mark_unread', 'flag', 'unflag', 'move', 'delete'])
    .describe('Bulk action to perform'),
  ids: idArraySchema(
    100,
    'Array of email UIDs (max 100). Get UIDs from list_emails or search_emails.',
  ),
  destination: z
    .string()
    .optional()
    .describe("Destination mailbox — required when action is 'move'"),
  dryRun: dryRunParam,
};

type BulkArgs = z.infer<z.ZodObject<typeof bulkInput>>;

function previewBulk(imap: ImapService, args: BulkArgs, count: number) {
  const { action, destination, mailbox } = args;
  sanitizeMailboxName(mailbox);
  if (action === 'move' && destination) sanitizeMailboxName(destination);
  const account = imap.resolveAccountName(args.account);
  const target = destination ? ` -> "${destination}"` : '';
  return structuredToolResult(
    `[DRY RUN] Would perform bulk "${action}" on ${count} email(s) in "${mailbox}"${target} on account "${account}".`,
    { action: 'bulk_action', bulkAction: action, account, mailbox, destination, count },
    true,
  );
}

async function writeBulk(imap: ImapService, args: BulkArgs, uids: number[]): Promise<BulkResult> {
  const { account = '', action, mailbox, destination = '' } = args;
  if (action === 'move') return imap.bulkMove(account, uids, mailbox, destination);
  if (action === 'delete') return imap.bulkDelete(account, uids, mailbox);
  return imap.bulkSetFlags(account, uids, mailbox, action);
}

async function runBulk(imap: ImapService, args: BulkArgs) {
  const { account = '', action, mailbox, ids, destination } = args;
  let count = ids.length;
  try {
    const uids = bulkUidSet(ids);
    count = uids.length;
    if (action === 'move' && !destination) {
      const text = 'Destination mailbox is required for "move" action.';
      return { isError: true, content: [{ type: 'text' as const, text }] };
    }
    if (args.dryRun) return previewBulk(imap, args, count);

    const result = await writeBulk(imap, args, uids);
    const { total, succeeded, failed } = result;
    await audit.log(
      'bulk_action',
      account,
      { mailbox, action, ids: total, succeeded, failed, destination },
      failed ? 'error' : 'ok',
      result.errors?.join('; '),
    );
    return {
      ...(failed ? { isError: true } : {}),
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await audit.log('bulk_action', account, { mailbox, action, ids: count }, 'error', message);
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `Bulk action failed: ${message}` }],
    };
  }
}

export default function registerBulkTools(server: McpServer, imapService: ImapService): void {
  server.registerTool(
    'bulk_action',
    {
      title: 'Run Bulk Action',
      description:
        'Batch operation on multiple emails by UID list. Supports mark_read, mark_unread, flag, unflag, move, and delete. delete moves the messages to Trash. Max 100 IDs per call. Returns success/failure counts.',
      inputSchema: bulkInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => runBulk(imapService, args),
  );
}
