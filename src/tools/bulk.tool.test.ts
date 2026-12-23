/**
 * bulk_action answered ok: true and audited "ok" when the server refused every
 * message, so a caller and the log both read a batch that did nothing as done.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import createServer from '../server.js';
import type ImapService from '../services/imap.service.js';
import { readAuditEntries } from '../test-support/audit-home.js';
import type { BulkResult } from '../types/index.js';
import registerBulkTools from './bulk.tool.js';

const { auditHome } = await vi.hoisted(async () => {
  const { pinAuditHome } = await import('../test-support/audit-home.js');
  return { auditHome: await pinAuditHome() };
});

afterAll(async () => {
  await auditHome.restore();
});

/** What ImapService.bulkDelete returns when the server answers NO. */
const REFUSED: BulkResult = {
  total: 2,
  succeeded: 0,
  failed: 2,
  errors: ['IMAP server rejected the move to Trash.'],
};
const PARTIAL: BulkResult = {
  total: 5,
  succeeded: 3,
  failed: 2,
  errors: ['Command failed: NO [LIMIT]'],
};
const DONE: BulkResult = { total: 2, succeeded: 2, failed: 0 };

interface ToolAnswer {
  isError?: boolean;
  text: string;
  structured: { ok: boolean; summary: string };
}

async function bulkDelete(outcome: BulkResult): Promise<ToolAnswer> {
  const server = createServer();
  registerBulkTools(server, { bulkDelete: async () => outcome } as unknown as ImapService);
  const client = new Client({ name: 'mailoo-bulk', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const result = await client.callTool({
      name: 'bulk_action',
      arguments: { account: 'work', action: 'delete', ids: [3, 5] },
    });
    return {
      isError: result.isError as boolean | undefined,
      text: (result.content as { text: string }[])[0].text,
      structured: result.structuredContent as ToolAnswer['structured'],
    };
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

async function lastEntry() {
  return (await readAuditEntries(auditHome)).at(-1);
}

describe('bulk_action outcome', () => {
  it('should return isError when no message was changed', async () => {
    expect((await bulkDelete(REFUSED)).isError).toBe(true);
  });

  it('should give the server reason when no message was changed', async () => {
    expect((await bulkDelete(REFUSED)).text).toContain(
      'Bulk "delete": 0 of 2 succeeded, 2 failed. IMAP server rejected the move to Trash.',
    );
  });

  it('should audit an error with the counts and the reason when no message was changed', async () => {
    await bulkDelete(REFUSED);

    expect(await lastEntry()).toMatchObject({
      tool: 'bulk_action',
      result: 'error',
      error: '0 of 2 succeeded, 2 failed. IMAP server rejected the move to Trash.',
    });
  });

  it('should name the succeeded and failed counts when part of the batch failed', async () => {
    expect((await bulkDelete(PARTIAL)).text).toContain(
      'Bulk "delete": 3 of 5 succeeded, 2 failed. Command failed: NO [LIMIT]',
    );
  });

  // Some messages did change, so it is not a failed call; ok must still not claim the batch is done.
  it('should report ok false without isError when part of the batch failed', async () => {
    const { isError, structured } = await bulkDelete(PARTIAL);

    expect({ isError: isError ?? false, ok: structured.ok }).toEqual({ isError: false, ok: false });
  });

  it('should audit an error with the counts when part of the batch failed', async () => {
    await bulkDelete(PARTIAL);

    expect(await lastEntry()).toMatchObject({
      result: 'error',
      error: '3 of 5 succeeded, 2 failed. Command failed: NO [LIMIT]',
    });
  });

  it('should report ok true with the counts alone when every message changed', async () => {
    const { isError, structured } = await bulkDelete(DONE);

    expect({ isError: isError ?? false, structured }).toEqual({
      isError: false,
      structured: { ok: true, summary: JSON.stringify(DONE, null, 2) },
    });
  });

  it('should audit ok when every message changed', async () => {
    await bulkDelete(DONE);

    expect(await lastEntry()).toMatchObject({ tool: 'bulk_action', result: 'ok' });
  });
});
