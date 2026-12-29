import { attachmentNode, mixedStructure } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  fetchServesRows,
} from '../test-support/imap-client-fake.js';
import { listedMessage, listers } from '../test-support/imap-listing.js';
import ImapService from './imap.service.js';

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    service = new ImapService(createMockConnectionManager(client));
  });

  describe('page order', () => {
    // Messages 1 and 3 share a date and message 2 has none: the tie goes to the
    // higher UID and the undated message sorts as the oldest, so the pages are 3,1 then 2.
    it.each(listers)(
      'should fetch the pages of %s newest first, undated last',
      async (_name, list) => {
        client.search.mockResolvedValue([1, 2, 3]);
        fetchServesRows(client, [
          listedMessage(1, '2026-03-01T10:00:00Z'),
          listedMessage(2),
          listedMessage(3, '2026-03-01T10:00:00Z'),
        ]);

        await list(service, { page: 1, pageSize: 2 });
        const firstPage = client.fetch.mock.calls.at(-1)?.[0];
        await list(service, { page: 2, pageSize: 2 });
        const secondPage = client.fetch.mock.calls.at(-1)?.[0];

        expect([firstPage, secondPage]).toEqual(['3,1', '2']);
      },
    );

    // UID FETCH answers in UID order, which is not date order.
    it.each(listers)('should return the items of a %s page newest first', async (_name, list) => {
      client.search.mockResolvedValue([1, 2]);
      fetchServesRows(client, [
        listedMessage(1, '2026-01-01T10:00:00Z'),
        listedMessage(2, '2026-02-01T10:00:00Z'),
      ]);

      const result = await list(service, {});

      expect(result.items.map((item) => item.id)).toEqual(['2', '1']);
    });
  });

  describe('listEmails ordering', () => {
    it('pages by date newest-first, not by UID', async () => {
      client.search.mockResolvedValue([1, 2]);
      const older = {
        uid: 2,
        envelope: { date: new Date('2020-01-01'), subject: 'old', from: [], to: [] },
        flags: new Set(),
      };
      const newer = {
        uid: 1,
        envelope: { date: new Date('2026-01-01'), subject: 'new', from: [], to: [] },
        flags: new Set(),
      };
      let fetchCalls = 0;
      client.fetch.mockImplementation(() => {
        fetchCalls += 1;
        const rows = fetchCalls === 1 ? [older, newer] : [newer];
        async function* fetchMock() {
          for (const row of rows) yield row;
        }
        return fetchMock();
      });

      const result = await service.listEmails('test', { pageSize: 1 });
      expect(result.items[0].subject).toBe('new');
      expect(result.items[0].id).toBe('1');
    });
  });

  describe('paging', () => {
    const threeDays = [1, 2, 3].map((uid) => listedMessage(uid, `2026-01-0${uid}T10:00:00Z`));

    beforeEach(() => {
      client.search.mockResolvedValue([1, 2, 3]);
      fetchServesRows(client, threeDays);
    });

    it.each(listers)('should report more pages on page 2 of 3 from %s', async (_name, list) => {
      const result = await list(service, { page: 2, pageSize: 1 });

      expect(result).toEqual({
        items: [expect.objectContaining({ id: '2' })],
        total: 3,
        page: 2,
        pageSize: 1,
        hasMore: true,
        truncated: false,
      });
    });

    it.each(listers)('should report no more pages on page 3 of 3 from %s', async (_name, list) => {
      const result = await list(service, { page: 3, pageSize: 1 });

      expect(result).toEqual({
        items: [expect.objectContaining({ id: '1' })],
        total: 3,
        page: 3,
        pageSize: 1,
        hasMore: false,
        truncated: false,
      });
    });

    it.each(listers)(
      'should return an empty page past the last one from %s',
      async (_name, list) => {
        const result = await list(service, { page: 4, pageSize: 1 });

        expect(result).toEqual({
          items: [],
          total: 3,
          page: 4,
          pageSize: 1,
          hasMore: false,
          truncated: false,
        });
      },
    );

    it.each(listers)(
      'should return an empty first page of 20 when %s matches nothing',
      async (_name, list) => {
        client.search.mockResolvedValue([]);

        const result = await list(service, {});

        expect(result).toEqual({
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
          hasMore: false,
          truncated: false,
        });
      },
    );
  });

  describe('attachment filter', () => {
    beforeEach(() => {
      client.search.mockResolvedValue([1, 2]);
      fetchServesRows(client, [
        listedMessage(1, '2026-01-01T10:00:00Z', { bodyStructure: { type: 'text/plain' } }),
        listedMessage(2, '2026-01-02T10:00:00Z', {
          bodyStructure: mixedStructure(attachmentNode('2', 'a.pdf')),
        }),
      ]);
    });

    it.each(listers)(
      'should keep only the messages with an attachment from %s',
      async (_name, list) => {
        const result = await list(service, { hasAttachment: true });

        expect(result.items.map((item) => item.id)).toEqual(['2']);
      },
    );

    it.each(listers)(
      'should keep only the messages without an attachment from %s',
      async (_name, list) => {
        const result = await list(service, { hasAttachment: false });

        expect(result.items.map((item) => item.id)).toEqual(['1']);
      },
    );
  });

  describe('paging a mailbox with imported mail', () => {
    const ids = Array.from({ length: 300 }, (_, i) => i + 1);
    // The first 50 UIDs carry the newest mail, outside a window of 250.
    const rows = ids.map((uid) =>
      listedMessage(
        uid,
        new Date(Date.UTC(2026, 0, 1, 0, 0, uid + (uid <= 50 ? 1000 : 0))).toISOString(),
      ),
    );

    beforeEach(() => {
      Object.assign(client, { mailbox: { uidValidity: 8n, path: 'INBOX' } });
      client.search.mockResolvedValue(ids);
      fetchServesRows(client, rows);
    });

    it.each(listers)(
      'should return every message exactly once in global date order from %s',
      async (_name, list) => {
        const actual: number[] = [];
        for (let page = 1; page <= 15; page += 1) {
          // eslint-disable-next-line no-await-in-loop
          const { items } = await list(service, { page, pageSize: 20 });
          actual.push(...items.map((item) => Number(item.id)));
        }
        expect(actual).toEqual([...ids.slice(0, 50).reverse(), ...ids.slice(50).reverse()]);
      },
    );

    it('should fetch dates only once across pages and a narrower search', async () => {
      await service.listEmails('test');
      await service.listEmails('test', { page: 5 });
      client.search.mockResolvedValue([3, 10, 298]);
      const result = await service.searchEmails('test', 'Message');
      const fetched = client.fetch.mock.calls
        .filter(([, spec]) => spec.envelope && !spec.flags)
        .flatMap(([range]) => String(range).split(',').map(Number));
      expect({ fetched, ids: result.items.map((item) => item.id) }).toEqual({
        fetched: ids,
        ids: ['10', '3', '298'],
      });
    });

    it.each(['folder', 'uidValidity', 'no epoch'])(
      'should discard old dates on a change of %s',
      async (change) => {
        await service.listEmails('test');
        const mailbox = change === 'folder' ? 'Other' : 'INBOX';
        Object.assign(client, {
          mailbox: { path: mailbox, uidValidity: { folder: 8n, uidValidity: 9n }[change] },
        });
        client.search.mockResolvedValue([1, 300]);
        fetchServesRows(client, [listedMessage(1, '2026-01-01'), listedMessage(300, '2026-02-01')]);
        const result = await service.listEmails('test', { mailbox, pageSize: 1 });
        expect(result.items.map((item) => item.id)).toEqual(['300']);
      },
    );

    it.each(listers)(
      'should resolve date ties by descending UID and put undated mail last in %s',
      async (_name, list) => {
        client.search.mockResolvedValue([1, 2, 3, 4]);
        fetchServesRows(client, [
          listedMessage(1, '1968-01-01'),
          listedMessage(2),
          listedMessage(3, '1968-01-01'),
          listedMessage(4),
        ]);
        const result = await list(service, {});
        expect(result.items.map((item) => item.id)).toEqual(['3', '1', '4', '2']);
      },
    );

    it.each(listers)(
      'should flag %s even if the missing metadata is outside the returned page',
      async (_name, list) => {
        client.search.mockResolvedValue([1, 3]);
        fetchServesRows(client, [rows[0]]);
        const first = await list(service, { pageSize: 1 });
        fetchServesRows(client, rows);
        const next = await list(service, {});
        expect([first.truncated, next.truncated, next.items.map((item) => item.id)]).toEqual([
          true,
          false,
          ['3', '1'],
        ]);
      },
    );

    it.each(listers)(
      'should flag a missing page row in %s after the index is complete',
      async (_name, list) => {
        client.search.mockResolvedValue([1, 3]);
        await list(service, {});
        fetchServesRows(client, [rows[0]]);
        const result = await list(service, {});
        expect([result.truncated, result.items.map((item) => item.id)]).toEqual([true, ['1']]);
      },
    );

    it('should apply a changed attachment filter to the same set of cached UIDs', async () => {
      client.search.mockResolvedValue([1, 2]);
      fetchServesRows(client, [
        rows[0],
        { ...rows[1], bodyStructure: mixedStructure(attachmentNode('2', 'a.pdf')) },
      ]);
      await service.listEmails('test');
      const withFile = await service.listEmails('test', { hasAttachment: true });
      const without = await service.listEmails('test', { hasAttachment: false });
      expect([withFile, without].map((page) => page.items.map((item) => item.id))).toEqual([
        ['2'],
        ['1'],
      ]);
    });

    it.each(listers)(
      'should bound the UID lists and keep a late attachment in %s',
      async (_name, list) => {
        const many = Array.from({ length: 1200 }, (_, i) => 4_000_000_000 + i);
        client.search.mockResolvedValue(many);
        fetchServesRows(
          client,
          many.map((uid) =>
            listedMessage(uid, '2026-01-01', {
              bodyStructure:
                uid === many.at(-1)
                  ? mixedStructure(attachmentNode('2', 'a.pdf'))
                  : { type: 'text/plain' },
            }),
          ),
        );
        const result = await list(service, { hasAttachment: true });
        expect({
          ids: result.items.map((item) => item.id),
          bounded: client.fetch.mock.calls.every(([range]) => String(range).length <= 8192),
        }).toEqual({ ids: [String(many.at(-1))], bounded: true });
      },
    );
  });
});
