import createServer from '../server.js';
import ImapService from '../services/imap.service.js';
import { readAuditEntries } from '../test-support/audit-home.js';
import callTool from '../test-support/call-tool.js';
import {
  createMockConnectionManager,
  createMockImapClient,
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
  client.fetchAll.mockResolvedValue([{ uid: 1 }, { uid: 4_294_967_295 }]);
  registerBulkTools(server, new ImapService(createMockConnectionManager(client)));
  const args = { action: 'flag', ids: [1, '4294967295', ' 1 '] };

  const preview = await callTool(server, 'bulk_action', { ...args, dryRun: true });
  const change = await callTool(server, 'bulk_action', args);
  const entry = (await readAuditEntries(auditHome)).at(-1);
  expect({
    summary: preview.content[0]?.text,
    preview: preview.structuredContent,
    change: JSON.parse(change.content[0]?.text ?? '{}'),
    writes: client.messageFlagsAdd.mock.calls,
    audited: entry?.params.ids,
  }).toMatchObject({
    summary: '[DRY RUN] Would perform bulk "flag" on 2 email(s) in "INBOX" on account "test".',
    preview: { ok: true, dryRun: true, data: { count: 2 } },
    change: { total: 2, succeeded: 2, failed: 0 },
    writes: [['1,4294967295', ['\\Flagged'], { uid: true }]],
    audited: 2,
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

it('should expose partial bulk results as errors to the MCP client and the audit log', async () => {
  const server = createServer();
  const partial = { total: 2, succeeded: 1, failed: 1, errors: ['UID 5 missing'] };
  registerBulkTools(server, { bulkMove: vi.fn().mockResolvedValue(partial) } as never);
  const response = await callTool(server, 'bulk_action', {
    action: 'move',
    account: 'work',
    ids: [3, 5],
    destination: 'Archive',
  });
  const entry = (await readAuditEntries(auditHome)).at(-1);
  expect([response.isError, JSON.parse(response.content[0]?.text ?? '{}'), entry?.result]).toEqual([
    true,
    partial,
    'error',
  ]);
});
