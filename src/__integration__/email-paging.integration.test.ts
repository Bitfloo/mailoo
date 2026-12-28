import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import createServer from '../server.js';
import registerEmailsTools from '../tools/emails.tool.js';
import { buildTestAccount, createTestServices, TEST_ACCOUNT_NAME } from './helpers/index.js';

describe('MCP pagination after an archive import', () => {
  const mailbox = 'ArchivePaging';
  const mcp = new Client({ name: 'mailoo-paging', version: '0.0.0' });
  const server = createServer();
  const services = createTestServices(buildTestAccount());
  // The old first-page window ignored the first 50 UIDs. Give those letters
  // the newest Date and tie within each group to exercise the UID tie-break.
  const serials = Array.from({ length: 300 }, (_, i) => i + 1);
  const expected = [...serials.slice(0, 50).reverse(), ...serials.slice(50).reverse()];

  beforeAll(async () => {
    const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
    await client.mailboxCreate(mailbox);
    for (const serial of serials) {
      const date = new Date(Date.UTC(2026, 0, serial <= 50 ? 2 : 1)).toUTCString();
      const raw = `Date: ${date}\r\nFrom: sender@localhost\r\nTo: test@localhost\r\nSubject: Imported-${serial}\r\n\r\nArchive\r\n`;
      // eslint-disable-next-line no-await-in-loop -- APPEND order determines the assigned UID
      await client.append(mailbox, raw);
    }
    registerEmailsTools(server, services.imapService, true);
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(local), server.connect(remote)]);
  });

  afterAll(async () => {
    try {
      await Promise.allSettled([mcp.close(), server.close()]);
      const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
      await client.mailboxDelete(mailbox);
    } finally {
      await services.connections.closeAll();
    }
  });

  it.each(['list_emails', 'search_emails'])(
    'should return every imported subject once in date order via %s',
    async (name) => {
      const filter = name === 'list_emails' ? { subject: 'Imported' } : { query: 'Imported' };
      const pageSize = 50;
      for (let offset = 0; offset < serials.length; offset += pageSize) {
        // eslint-disable-next-line no-await-in-loop -- successive requests share the same mailbox index
        const result = await mcp.callTool({
          name,
          arguments: {
            account: TEST_ACCOUNT_NAME,
            mailbox,
            page: offset / pageSize + 1,
            pageSize,
            ...filter,
          },
        });
        expect(result.isError).toBeFalsy();
        const first = Array.isArray(result.content) && result.content[0];
        if (first?.type !== 'text') throw new Error('Expected an MCP text page');
        const subjects = [...String(first.text).matchAll(/Imported-(\d+)/g)].map((m) =>
          Number(m[1]),
        );
        expect(subjects).toEqual(expected.slice(offset, offset + pageSize));
      }
    },
  );
});
