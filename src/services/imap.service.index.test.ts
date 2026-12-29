import type { FetchMessageObject, FetchQueryObject } from 'imapflow';

import { singlePartAttachment } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  requireUidRange,
} from '../test-support/imap-client-fake.js';
import ImapService from './imap.service.js';
import { INDEX_LIMIT } from './imap-index.js';

it('should reuse dates and attachment data when three of 100,000 unread messages change', async () => {
  const client = createMockImapClient();
  Object.assign(client, { mailbox: { uidValidity: 8n, path: 'INBOX' } });
  const service = new ImapService(createMockConnectionManager(client));
  // The measured regression occurs at 100,000 matches. Gaps distinguish UIDs from sequence numbers.
  expect(INDEX_LIMIT).toBe(100_000);
  const ids = Array.from({ length: INDEX_LIMIT }, (_, i) => (i + 1) * 2);
  client.search.mockResolvedValue(ids);
  client.fetch.mockImplementation(async function* fetchRows(
    range: string,
    query: FetchQueryObject,
    options,
  ) {
    requireUidRange('fetch', range, options);
    yield* range
      .split(',')
      .map(Number)
      .map((uid): FetchMessageObject => {
        const row: FetchMessageObject = { seq: uid / 2, uid };
        if (query.envelope) {
          row.envelope = { date: new Date(uid * 1000), subject: uid === 2 ? 'Message' : 'Other' };
        }
        if (query.flags) row.flags = new Set(uid <= 6 ? ['\\Seen'] : []);
        if (query.bodyStructure) {
          row.bodyStructure = uid === 200_004 ? singlePartAttachment : { type: 'text/plain' };
        }
        return row;
      });
  });
  const indexReads = () =>
    client.fetch.mock.calls
      .filter(([, query]) => query.envelope && !query.flags)
      .map(([range]) => range);

  const filter = { seen: false, hasAttachment: false, pageSize: 2 };
  await service.listEmails('test', filter);
  client.fetch.mockClear();
  client.search.mockResolvedValue([...ids.slice(3), 200_002, 200_004, 200_006]);
  const first = await service.listEmails('test', filter);
  const second = await service.listEmails('test', { ...filter, page: 2 });
  const newEntries = indexReads();

  // Read mail can still match a subject search. Restoring a date cannot restore its MIME data.
  client.fetch.mockClear();
  client.search.mockResolvedValue([2]);
  await service.searchEmails('test', 'Message');
  await service.searchEmails('test', 'Message', { hasAttachment: false });
  expect({
    total: first.total,
    order: [...first.items, ...second.items].map(({ id }) => id),
    newEntries,
    restored: indexReads(),
  }).toEqual({
    total: INDEX_LIMIT - 1,
    order: ['200006', '200002', '200000', '199998'],
    newEntries: ['200002,200004,200006'],
    restored: ['2', '2'],
  });
});
