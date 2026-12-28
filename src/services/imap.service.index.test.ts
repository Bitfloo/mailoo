import {
  createMockConnectionManager,
  createMockImapClient,
  requireUidRange,
} from '../test-support/imap-client-fake.js';
import ImapService from './imap.service.js';

it('should keep matching dates and attachment data when a full index changes membership', async () => {
  const client = createMockImapClient();
  Object.assign(client, { mailbox: { uidValidity: 8n, path: 'INBOX' } });
  const service = new ImapService(createMockConnectionManager(client));
  const ids = Array.from({ length: 100_000 }, (_, i) => i + 1);
  client.search.mockResolvedValue(ids);
  client.fetch.mockImplementation(async function* fetchRows(range: string, query, options) {
    requireUidRange('fetch', range, options);
    yield* range.split(',').map((uid) => ({
      uid: Number(uid),
      envelope: { date: new Date(Number(uid) * 1000) },
      ...(query.bodyStructure ? { bodyStructure: { type: 'text/plain' } } : {}),
    }));
  });
  const indexReads = () =>
    client.fetch.mock.calls
      .filter(([, query]) => query.envelope && !query.flags)
      .map(([range]) => range);

  const filter = { hasAttachment: false, pageSize: 2 };
  await service.listEmails('test', filter);
  client.fetch.mockClear();
  client.search.mockResolvedValue([...ids.slice(3), 100_001, 100_002, 100_003]);
  const first = await service.listEmails('test', filter);
  const second = await service.listEmails('test', { ...filter, page: 2 });
  const newEntries = indexReads();

  // A narrower search can bring an evicted UID back. Its date alone cannot restore its MIME data.
  client.fetch.mockClear();
  client.search.mockResolvedValue([1]);
  await service.searchEmails('test', 'Message');
  await service.searchEmails('test', 'Message', filter);
  expect({
    order: [...first.items, ...second.items].map(({ id }) => id),
    newEntries,
    restored: indexReads(),
  }).toEqual({
    order: ['100003', '100002', '100001', '100000'],
    newEntries: ['100001,100002,100003'],
    restored: ['1', '1'],
  });
});
