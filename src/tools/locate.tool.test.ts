/**
 * An IMAP UID names a message in one mailbox only. The tool used to hand back a
 * folder name alone, so the caller deleted whatever carried the old ID there.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import createServer from '../server.js';
import ImapService from '../services/imap.service.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  gmailMailboxes,
} from '../test-support/imap-client-fake.js';
import registerLocateTools from './locate.tool.js';

const NEWSLETTER = '<newsletter@example.com>';

/** A Gmail account: the newsletter is 500 in All Mail and 12 in INBOX, where 500 is a contract. */
const MAILBOXES: Record<string, Record<string, string>> = {
  '[Gmail]/All Mail': { 500: NEWSLETTER },
  INBOX: { 12: NEWSLETTER, 500: '<contract@example.com>' },
};

async function findInAllMail(mailboxes: Record<string, Record<string, string>>): Promise<string> {
  const imapClient = createMockImapClient();
  let selected = '';
  imapClient.list.mockResolvedValue(gmailMailboxes().map((mb) => ({ ...mb, listed: true })));
  imapClient.getMailboxLock.mockImplementation(async (path: string) => {
    selected = path;
    return { release: () => undefined };
  });
  imapClient.fetchOne.mockImplementation(async (uid: string) => ({
    headers: Buffer.from(`Message-ID: ${mailboxes[selected]?.[uid]}\r\n\r\n`),
  }));
  imapClient.search.mockImplementation(async (query: { header: Record<string, string> }) =>
    Object.entries(mailboxes[selected] ?? {})
      .filter(([, messageId]) => messageId === query.header['message-id'])
      .map(([uid]) => Number(uid)),
  );
  const server = createServer();
  registerLocateTools(
    server,
    new ImapService(createMockConnectionManager(imapClient)),
  );
  const client = new Client({ name: 'mailoo-locate', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const result = await client.callTool({
      name: 'find_email_folder',
      arguments: { emailId: '500', sourceMailbox: '[Gmail]/All Mail' },
    });
    return (result.structuredContent as { summary: string }).summary;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

describe('find_email_folder', () => {
  it('should list the folder with the email ID the message has in it', async () => {
    const text = await findInAllMail(MAILBOXES);

    expect(text.split('\n').filter((line) => line.startsWith('  • '))).toEqual([
      '  • INBOX — emailId 12',
    ]);
  });

  it('should tell the caller to pass the listed email ID together with its folder', async () => {
    const text = await findInAllMail(MAILBOXES);

    expect(text).toContain(
      'For move_email or delete_email, pass a folder together with an emailId listed next to it. ' +
        'An ID from another folder can name a different message.',
    );
  });

  it('should list every email ID when the folder holds two copies of the message', async () => {
    const text = await findInAllMail({
      ...MAILBOXES,
      INBOX: { 12: NEWSLETTER, 40: NEWSLETTER },
    });

    expect(text).toContain('  • INBOX — emailId 12, 40');
  });
});
