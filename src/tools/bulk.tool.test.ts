import createServer from '../server.js';
import ImapService from '../services/imap.service.js';
import { readAuditEntries } from '../test-support/audit-home.js';
import callTool from '../test-support/call-tool.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  fetchUidRows,
} from '../test-support/imap-client-fake.js';
import registerBulkTools from './bulk.tool.js';

const { auditHome } = await vi.hoisted(async () => {
  const { pinAuditHome } = await import('../test-support/audit-home.js');
  return { auditHome: await pinAuditHome() };
});

afterAll(async () => {
  await auditHome.restore();
});

it('should count each UID once in a bulk preview and the corresponding flag change', async () => {
  const server = createServer();
  const client = createMockImapClient();
  client.fetchAll.mockImplementation(fetchUidRows(1, 4_294_967_295));
  registerBulkTools(server, new ImapService(createMockConnectionManager(client)));
  const args = { action: 'flag', ids: [1, '4294967295', ' 1 '] };

  const preview = await callTool(server, 'bulk_action', { ...args, dryRun: true });
  const change = await callTool(server, 'bulk_action', args);
  const entry = (await readAuditEntries(auditHome)).at(-1);
  expect({
    summary: preview.content[0]?.text,
    preview: preview.structuredContent,
    isError: change.isError ?? false,
    change: JSON.parse(change.content[0]?.text ?? '{}'),
    structured: change.structuredContent,
    writes: client.messageFlagsAdd.mock.calls,
    audited: entry,
  }).toMatchObject({
    summary: '[DRY RUN] Would perform bulk "flag" on 2 email(s) in "INBOX" on account "test".',
    preview: { ok: true, dryRun: true, data: { count: 2 } },
    isError: false,
    change: { total: 2, succeeded: 2, failed: 0 },
    structured: { ok: true, summary: change.content[0]?.text },
    writes: [['1,4294967295', ['\\Flagged'], { uid: true }]],
    audited: { tool: 'bulk_action', result: 'ok', params: { ids: 2, succeeded: 2, failed: 0 } },
  });
});

it.each(['abc', '01', '1e2', '0x10', '1.0', 0, -1, 4_294_967_296])(
  'should reject UID %j in the whole bulk request before IMAP in preview and write mode',
  async (id) => {
    const server = createServer();
    const connections = createMockConnectionManager(createMockImapClient());
    registerBulkTools(server, new ImapService(connections));
    const args = { action: 'delete', ids: [7, id] };
    const preview = await callTool(server, 'bulk_action', { ...args, dryRun: true });
    const change = await callTool(server, 'bulk_action', args);
    const reason =
      id === 4_294_967_296
        ? 'Email ID must be a positive integer UID'
        : `Invalid email ID "${id}": must be a positive integer UID`;
    const failure = { isError: true, content: [{ text: `Bulk action failed: ${reason}` }] };
    expect([preview, change, connections.getImapClient.mock.calls]).toMatchObject([
      failure,
      failure,
      [],
    ]);
  },
);

// An IMAP command can resolve without changing all requested messages.
// Both the MCP caller and the audit log need the counts before deciding what to retry.
it.each([
  {
    action: 'move',
    present: [3],
    accepted: true,
    succeeded: 1,
    errors: ['UIDs missing before write: 5'],
  },
  {
    action: 'delete',
    present: [3, 5],
    accepted: false,
    succeeded: 0,
    errors: ['IMAP server rejected the move to Trash.'],
  },
  {
    action: 'delete',
    present: [3],
    accepted: false,
    succeeded: 0,
    errors: ['UIDs missing before write: 5', 'IMAP server rejected the move to Trash.'],
  },
])(
  'should report and audit an incomplete $action when the folder holds $present and MOVE returns $accepted',
  async ({ action, present, accepted, succeeded, errors }) => {
    const server = createServer();
    const client = createMockImapClient();
    client.fetchAll.mockImplementation(fetchUidRows(...present));
    client.messageMove.mockResolvedValue(
      accepted ? { path: 'INBOX', destination: 'Archive' } : false,
    );
    registerBulkTools(server, new ImapService(createMockConnectionManager(client)));
    const response = await callTool(server, 'bulk_action', {
      action,
      account: 'test',
      ids: [3, 5],
      ...(action === 'move' ? { destination: 'Archive' } : {}),
    });
    const failed = 2 - succeeded;
    const text = response.content[0]?.text;
    expect({
      isError: response.isError,
      result: JSON.parse(text ?? '{}'),
      structured: response.structuredContent,
      audit: (await readAuditEntries(auditHome)).at(-1),
    }).toMatchObject({
      isError: true,
      result: { total: 2, succeeded, failed, errors },
      structured: { ok: false, summary: text },
      audit: {
        tool: 'bulk_action',
        result: 'error',
        params: { action, ids: 2, succeeded, failed },
        error: errors.join('; '),
      },
    });
  },
);
