import { unreadableSearchAnswer } from '../test-support/fake-imapflow.js';
import { attachmentNode, mixedStructure } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  fetchServesRows,
  requireUidRange,
} from '../test-support/imap-client-fake.js';
import type { MimeSpec } from '../test-support/imap-wire-structure.js';
import { parsedBodystructure } from '../test-support/imap-wire-structure.js';
import ImapService, { EMBEDDED_HEADERS_MAX_BYTES } from './imap.service.js';

/** A row of the ENVELOPE FETCH; a message without a Date header has no envelope date. */
function listedMessage(uid: number, date?: string, fields: object = {}) {
  return {
    uid,
    envelope: {
      ...(date ? { date: new Date(date) } : {}),
      subject: `Message ${uid}`,
      from: [],
      to: [],
    },
    flags: new Set<string>(),
    ...fields,
  };
}

interface ListOptions {
  page?: number;
  pageSize?: number;
  since?: string;
  before?: string;
  hasAttachment?: boolean;
}

type Lister = (svc: ImapService, options: ListOptions) => ReturnType<ImapService['listEmails']>;

/** listEmails and searchEmails share the paging, the date order and the attachment filter. */
const listers: [string, Lister][] = [
  ['listEmails', async (svc, options) => svc.listEmails('test', options)],
  ['searchEmails', async (svc, options) => svc.searchEmails('test', 'Message', options)],
];

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    connections = createMockConnectionManager(client);
    service = new ImapService(connections);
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

  describe('a since or before that is no date', () => {
    it.each(
      listers.flatMap(([name, list]) =>
        (['since', 'before'] as const).flatMap((filter) =>
          [
            '31.12.2020',
            'last week',
            '2026-13-01',
            'today-7',
            '2026-02-29',
            '03/04/2026',
            '2026-02-30T12:00Z',
            '',
          ].map((value) => [name, filter, value, list] as const),
        ),
      ),
    )(
      'should be refused by %s, not left out of the search: %s "%s"',
      async (...[, filter, value, list]) => {
        const { error } = await list(service, { [filter]: value }).then(
          () => ({ error: 'listed' }),
          (err: unknown) => ({ error: (err as Error).message }),
        );

        expect({ error, searches: client.search.mock.calls.length }).toEqual({
          error: `${filter} must be an ISO 8601 date such as 2026-10-01, got "${value}"`,
          searches: 0,
        });
      },
    );
  });

  it.each([
    { largerThan: Number.MAX_VALUE },
    { smallerThan: Number.MAX_VALUE },
    { largerThan: 2 ** 43 },
    { smallerThan: 2 ** 43 },
  ])('should refuse an unrepresentable size before SEARCH for %j', async (filter) => {
    await expect(service.searchEmails('test', 'Message', filter)).rejects.toThrow(/size/i);
    expect(client.search.mock.calls).toEqual([]);
  });

  describe('listEmails date criteria', () => {
    it('passes since and before to IMAP as Date values, not strings', async () => {
      client.search.mockResolvedValue([]);
      await service.listEmails('test', {
        since: '2026-01-01',
        before: '2026-02-01',
      });
      expect(client.search).toHaveBeenCalledWith(
        {
          since: new Date('2026-01-01'),
          before: new Date('2026-02-01'),
        },
        { uid: true, strict: true },
      );
    });
  });

  describe('searchEmails', () => {
    it('passes since and before as IMAP Date values, not strings', async () => {
      client.search.mockResolvedValue([]);
      await service.searchEmails('test', 'invoice', {
        since: '2026-01-01',
        before: '2026-02-01',
      });
      expect(client.search).toHaveBeenCalledWith(
        expect.objectContaining({
          since: new Date('2026-01-01'),
          before: new Date('2026-02-01'),
        }),
        { uid: true, strict: true },
      );
    });

    it('should flag the page as truncated when the answer was cut short', async () => {
      client.search.mockImplementation(
        async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
          if (options?.strict) throw unreadableSearchAnswer();
          return [10];
        },
      );
      fetchServesRows(client, [
        {
          uid: 10,
          envelope: {
            date: new Date('2026-03-02T09:00:00Z'),
            subject: 'invoice',
            from: [{ address: 'a@example.com' }],
            to: [{ address: 'b@example.com' }],
          },
          flags: new Set<string>(),
          bodyStructure: { type: 'text/plain' },
        },
      ]);

      const result = await service.searchEmails('test', 'invoice');

      expect({ truncated: result.truncated, items: result.items.length }).toEqual({
        truncated: true,
        items: 1,
      });
    });

    it('should flag the page as partial when the answer dropped entries', async () => {
      client.search.mockImplementation(
        async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
          if (options?.strict) throw unreadableSearchAnswer(['entries discarded']);
          return [10];
        },
      );
      fetchServesRows(client, [listedMessage(10, '2026-03-02T10:00:00Z')]);

      const result = await service.searchEmails('test', 'invoice');

      expect({ truncated: result.truncated, items: result.items.length }).toEqual({
        truncated: true,
        items: 1,
      });
    });

    it('should flag the page when the answer lost entries and had a junk line', async () => {
      client.search.mockImplementation(
        async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
          if (options?.strict) {
            throw unreadableSearchAnswer(['result truncated', 'unparseable response']);
          }
          return [10];
        },
      );
      fetchServesRows(client, [listedMessage(10, '2026-03-02T10:00:00Z')]);

      const result = await service.searchEmails('test', 'invoice');

      expect({ truncated: result.truncated, items: result.items.length }).toEqual({
        truncated: true,
        items: 1,
      });
    });

    it('should keep the list complete when the only problem was an unrelated line', async () => {
      client.search.mockImplementation(
        async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
          if (options?.strict) throw unreadableSearchAnswer(['unparseable response']);
          return [10];
        },
      );
      fetchServesRows(client, [listedMessage(10, '2026-03-02T10:00:00Z')]);

      const result = await service.searchEmails('test', 'invoice');

      expect({ truncated: result.truncated, items: result.items.length }).toEqual({
        truncated: false,
        items: 1,
      });
    });

    it('should read an empty result when no SEARCH line arrived', async () => {
      client.search.mockImplementation(
        async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
          if (options?.strict) throw unreadableSearchAnswer(['no answer']);
          return [];
        },
      );

      const result = await service.searchEmails('test', 'invoice');

      expect({ truncated: result.truncated, items: result.items.length }).toEqual({
        truncated: false,
        items: 0,
      });
      expect(client.search).toHaveBeenCalledTimes(2);
    });

    it('should rethrow a connection error instead of returning a list', async () => {
      client.search.mockRejectedValue(
        Object.assign(new Error('Connection closed'), { code: 'NoConnection' }),
      );

      await expect(service.searchEmails('test', 'invoice')).rejects.toThrow('Connection closed');
      expect(client.search).toHaveBeenCalledTimes(1);
    });

    it('should rethrow a failure that is not an unreadable SEARCH answer', async () => {
      client.search.mockRejectedValue(
        Object.assign(new Error('SMTP is down'), { details: { problems: ['result truncated'] } }),
      );

      await expect(service.searchEmails('test', 'invoice')).rejects.toThrow('SMTP is down');
      expect(client.search).toHaveBeenCalledTimes(1);
    });
  });

  describe('listEmails criteria', () => {
    it.each([
      [{}, {}],
      [{ since: '2026-01-01' }, { since: new Date('2026-01-01') }],
      [{ before: '2026-02-01' }, { before: new Date('2026-02-01') }],
      [{ from: 'alice@example.test' }, { from: 'alice@example.test' }],
      [{ subject: 'Invoice' }, { subject: 'Invoice' }],
      [{ seen: true }, { seen: true }],
      [{ seen: false }, { seen: false }],
      [{ flagged: true }, { flagged: true }],
      [{ flagged: false }, { flagged: false }],
      [{ answered: true }, { answered: true }],
      [{ answered: false }, { answered: false }],
      // IMAP has no attachment search; that filter reads the BODYSTRUCTURE afterwards.
      [{ hasAttachment: true }, {}],
    ])('should send the exact criteria for the options %j', async (options, criteria) => {
      await service.listEmails('test', options);

      expect(client.search).toHaveBeenCalledWith(criteria, { uid: true, strict: true });
    });
  });

  describe('searchEmails criteria', () => {
    const anyField = { or: [{ subject: 'invoice' }, { from: 'invoice' }, { body: 'invoice' }] };

    it.each([
      [{}, anyField],
      [{ to: 'bob@example.test' }, { ...anyField, to: 'bob@example.test' }],
      // largerThan and smallerThan are in KiB; SEARCH LARGER and SMALLER take octets.
      [{ largerThan: 10 }, { ...anyField, larger: 10_240 }],
      [{ smallerThan: 5 }, { ...anyField, smaller: 5120 }],
      [{ largerThan: 0.1 }, { ...anyField, larger: 102 }],
      [{ largerThan: -1 }, { ...anyField, larger: 0 }],
      [{ smallerThan: 1.3 }, { ...anyField, smaller: 1332 }],
      [{ largerThan: 1.2 }, { ...anyField, larger: 1228 }],
      [{ since: '2024-02-29T13:00:00' }, { ...anyField, since: new Date('2024-02-29T13:00:00') }],
      [
        { before: '2024-02-29T13:00:00+02:00' },
        { ...anyField, before: new Date('2024-02-29T11:00:00Z') },
      ],
      // No message is smaller than one octet, and imapflow would leave out a zero.
      [{ smallerThan: 0 }, { ...anyField, smaller: 1 }],
      [{ answered: true }, { ...anyField, answered: true }],
      [{ answered: false }, { ...anyField, answered: false }],
      [{ since: '2026-01-01' }, { ...anyField, since: new Date('2026-01-01') }],
      [{ before: '2026-02-01' }, { ...anyField, before: new Date('2026-02-01') }],
      [{ hasAttachment: false }, anyField],
    ])(
      'should send the exact criteria for "invoice" with the options %j',
      async (options, criteria) => {
        await service.searchEmails('test', 'invoice', options);

        expect(client.search).toHaveBeenCalledWith(criteria, { uid: true, strict: true });
      },
    );

    it('should search with no criteria when the query is empty', async () => {
      await service.searchEmails('test', '');

      expect(client.search).toHaveBeenCalledWith({}, { uid: true, strict: true });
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

  describe('a cut answer with nothing to page', () => {
    it.each(listers)('should keep the flag on an empty result from %s', async (_name, list) => {
      client.search.mockImplementation(
        async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
          if (options?.strict) throw unreadableSearchAnswer();
          return [];
        },
      );

      const result = await list(service, {});

      expect({ truncated: result.truncated, items: result.items.length }).toEqual({
        truncated: true,
        items: 0,
      });
    });

    it.each(listers)(
      'should keep the flag on a page past the last one from %s',
      async (_name, list) => {
        client.search.mockImplementation(
          async (_criteria: Record<string, unknown>, options?: { strict?: boolean }) => {
            if (options?.strict) throw unreadableSearchAnswer();
            return [10];
          },
        );
        fetchServesRows(client, [listedMessage(10, '2026-03-02T10:00:00Z')]);

        const result = await list(service, { page: 2, pageSize: 1 });

        expect({ truncated: result.truncated, items: result.items.length }).toEqual({
          truncated: true,
          items: 0,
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

  describe('preview', () => {
    const POLISH = 'Zażółć gęślą jaźń';

    const BASE64_UTF8 = Buffer.from(POLISH).toString('base64');

    /**
     * BODYSTRUCTURE of multipart/alternative mail as imapflow parses it. The plain part is base64,
     * as many clients send non-ASCII text: decoding the whole TEXT section by it yields no text.
     */
    const alternative = {
      type: 'multipart/alternative',
      parameters: { boundary: 'b1' },
      childNodes: [
        {
          part: '1',
          type: 'text/plain',
          parameters: { charset: 'utf-8' },
          encoding: 'base64',
          size: 36,
          lineCount: 1,
        },
        {
          part: '2',
          type: 'text/html',
          parameters: { charset: 'utf-8' },
          encoding: '7bit',
          size: 19,
          lineCount: 1,
        },
      ],
    };
    const alternativeText = [
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      BASE64_UTF8,
      '--b1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>HTML version</p>',
      '--b1--',
      '',
    ].join('\r\n');
    const plainSinglePart = {
      type: 'text/plain',
      parameters: { charset: 'utf-8' },
      encoding: '7bit',
      size: 4209,
      lineCount: 2101,
    };

    const htmlSinglePart = {
      type: 'text/html',
      parameters: { charset: 'utf-8' },
      encoding: '7bit',
      size: 30,
      lineCount: 1,
    };

    /**
     * UID FETCH BODY.PEEK[section]<start.maxLength> as a server answers it: those octets of each
     * message's section, or NIL, which imapflow hands over as false, for a section it lacks.
     * A FETCH of a section in `refused` fails as a server's NO does. With `ignorePartial` the
     * server sends the whole section whatever maxLength asked, as some servers do; with
     * `failAtUid` the FETCH fails when it reaches that message, as imapflow does when a literal
     * is over its ceiling. Page FETCHes (no bodyParts) go to the rows listPage set up.
     */
    function serveSections(
      byUid: Record<number, Record<string, string>>,
      refused: string[] = [],
      { ignorePartial = false, failAtUid }: { ignorePartial?: boolean; failAtUid?: number } = {},
    ) {
      const asked: { key: string; start: number; maxLength?: number }[] = [];
      const sent = new Map<number, number>();
      const pageFetch = client.fetch.getMockImplementation();
      client.fetch.mockImplementation(
        (
          range: string,
          query: { bodyParts?: { key: string; start: number; maxLength?: number }[] },
          options?: { uid?: boolean },
        ) => {
          if (!query.bodyParts) return pageFetch?.(range, query, options);
          requireUidRange('fetch', range, options);
          asked.push(...query.bodyParts);
          const [{ key, start, maxLength }] = query.bodyParts;
          const end = maxLength === undefined || ignorePartial ? undefined : start + maxLength;
          async function* sectionFetch() {
            if (refused.includes(key)) throw new Error('Command failed');
            for (const uid of range.split(',').map(Number)) {
              if (uid === failAtUid) throw new Error('Literal too large');
              const text = byUid[uid]?.[key];
              const octets = text === undefined ? false : Buffer.from(text).subarray(start, end);
              if (octets) sent.set(uid, (sent.get(uid) ?? 0) + octets.length);
              yield { uid, bodyParts: new Map([[key.toLowerCase(), octets]]) };
            }
          }
          return sectionFetch();
        },
      );
      // imapflow's fetchAll drains fetch and returns the rows after the FETCH completes.
      client.fetchAll.mockImplementation(async (...args: unknown[]) => {
        const rows: unknown[] = [];
        for await (const row of client.fetch(...args)) rows.push(row);
        return rows;
      });
      return { asked, sent };
    }

    /** One page of messages with these BODYSTRUCTUREs, UIDs 1, 2, … in order. */
    function listPage(...bodyStructures: object[]) {
      client.search.mockResolvedValue(bodyStructures.map((_, i) => i + 1));
      fetchServesRows(
        client,
        bodyStructures.map((bodyStructure, i) =>
          listedMessage(i + 1, `2026-10-2${i + 1}T09:12:44Z`, { bodyStructure }),
        ),
      );
    }

    async function previewsById(
      list: Lister = async (svc, options) => svc.listEmails('test', options),
    ) {
      const { items } = await list(service, {});
      return Object.fromEntries(items.map((item) => [item.id, item.preview]));
    }

    it.each(listers)(
      'should preview the plain part of multipart/alternative mail in %s',
      async (_name, list) => {
        listPage(alternative);
        serveSections({ 1: { TEXT: alternativeText, 1: BASE64_UTF8, 2: '<p>HTML version</p>' } });

        expect(await previewsById(list)).toEqual({ 1: POLISH });
      },
    );

    it.each(listers)(
      'should give each message on a %s page its own preview',
      async (_name, list) => {
        // Messages 1 and 3 share the TEXT section, message 2 is fetched by part 1.
        listPage(plainSinglePart, alternative, plainSinglePart);
        serveSections({
          1: { TEXT: 'First message' },
          2: { TEXT: alternativeText, 1: BASE64_UTF8 },
          3: { TEXT: 'Third message' },
        });

        expect(await previewsById(list)).toEqual({
          1: 'First message',
          2: POLISH,
          3: 'Third message',
        });
      },
    );

    // A message that is only a forwarded one has the forwarded text for its preview. Its section is
    // the whole forwarded message, which is cut at the header block and decoded by the encoding the
    // forwarded message states. The headers get a window of their own ahead of the 4096 octets.
    const forwarded = (disposition?: 'inline' | 'attachment'): MimeSpec => ({
      type: 'multipart/mixed',
      parts: [
        {
          type: 'message/rfc822',
          disposition,
          body: { type: 'text/plain', charset: 'utf-8', encoding: 'quoted-printable' },
        },
      ],
    });
    const FORWARDED_SECTION =
      'From: a@example.com\r\nSubject: Original\r\n\r\nZa=C5=BC=C3=B3=C5=82=C4=87';

    it.each(listers)(
      'should preview the text of a message inside a message in %s',
      async (_name, list) => {
        listPage(await parsedBodystructure(forwarded()));
        const { asked } = serveSections({ 1: { 1: FORWARDED_SECTION } });

        expect(await previewsById(list)).toEqual({ 1: 'Zażółć' });
        expect(asked).toEqual([{ key: '1', start: 0, maxLength: 65_536 + 4096 }]);
      },
    );

    it('should preview a long forwarded header block and the text after it', async () => {
      listPage(await parsedBodystructure(forwarded()));
      const headers = `X-Trace: ${'t'.repeat(60_000)}\r\n\r\n`;
      serveSections({ 1: { 1: `${headers}Za=C5=BC=C3=B3=C5=82=C4=87` } });

      expect(await previewsById()).toEqual({ 1: 'Zażółć' });
    });

    it('should preview the text when the blank line sits past 64 KiB but inside the preview window', async () => {
      listPage(await parsedBodystructure(forwarded()));
      const headers = `X-Trace: ${'t'.repeat(EMBEDDED_HEADERS_MAX_BYTES + 100)}\r\n\r\n`;
      serveSections({ 1: { 1: `${headers}Za=C5=BC=C3=B3=C5=82=C4=87` } });

      expect(await previewsById()).toEqual({ 1: 'Zażółć' });
    });

    it('should give a message of its own part 1 a window of its own beside plain part 1 mail', async () => {
      listPage(await parsedBodystructure(forwarded()), alternative);
      const { asked } = serveSections({
        1: { 1: FORWARDED_SECTION },
        2: { 1: BASE64_UTF8 },
      });

      expect(await previewsById()).toEqual({ 1: 'Zażółć', 2: POLISH });
      expect(asked.map((section) => [section.key, section.maxLength])).toEqual([
        ['1', 65_536 + 4096],
        ['1', 4096],
      ]);
    });

    it('should list an attachment message/rfc822 without a preview from its body', async () => {
      listPage(await parsedBodystructure(forwarded('attachment')));
      const { asked } = serveSections({ 1: { 1: FORWARDED_SECTION, TEXT: 'Raw' } });

      expect(await previewsById()).toEqual({ 1: undefined });
      expect(asked).toEqual([]);
    });

    it('should preview HTML-only mail as text', async () => {
      listPage(htmlSinglePart);
      serveSections({ 1: { TEXT: '<p>Only <b>HTML</b> here</p>' } });

      expect(await previewsById()).toEqual({ 1: 'Only HTML here' });
    });

    // A blank line is 2 octets: 2045 of them put the text at octet 4090, so six of its characters
    // fit in 4096; 2100 put it at octet 4200.
    it.each([
      [2045, 'Text 1'],
      [2100, undefined],
    ])(
      'should read only the first 4096 octets of a part (text after %i blank lines → %s)',
      async (blankLines, preview) => {
        listPage(plainSinglePart);
        serveSections({ 1: { TEXT: `${'\r\n'.repeat(blankLines)}Text 123456789` } });

        expect(await previewsById()).toEqual({ 1: preview });
      },
    );

    // A server that honours the partial FETCH sends only 4096 octets of a 1 MiB part.
    it('should ask the server for 4096 octets of each previewed part', async () => {
      listPage(plainSinglePart, alternative);
      const server = serveSections({
        1: { TEXT: `Large ${'x'.repeat(1024 * 1024)}` },
        2: { 1: `${BASE64_UTF8}${'A'.repeat(1024 * 1024)}` },
      });

      await previewsById();

      expect({ asked: server.asked, sent: Object.fromEntries(server.sent) }).toEqual({
        asked: [
          { key: 'TEXT', start: 0, maxLength: 4096 },
          { key: '1', start: 0, maxLength: 4096 },
        ],
        sent: { 1: 4096, 2: 4096 },
      });
    });

    it('should still ask for 4096 octets from a server that sends the whole part', async () => {
      listPage(plainSinglePart);
      const server = serveSections({ 1: { TEXT: `Large ${'x'.repeat(8192)}` } }, [], {
        ignorePartial: true,
      });

      await previewsById();

      expect(server.asked).toEqual([{ key: 'TEXT', start: 0, maxLength: 4096 }]);
    });

    it('should list a message without a preview when the server answers NIL', async () => {
      listPage(alternative);
      serveSections({});

      expect(await previewsById()).toEqual({ 1: undefined });
    });

    it("should keep another section's previews when the server refuses one section", async () => {
      // Message 1 is fetched by TEXT, message 2 by part 1.
      listPage(plainSinglePart, alternative);
      serveSections({ 2: { 1: BASE64_UTF8 } }, ['TEXT']);

      expect(await previewsById()).toEqual({ 1: undefined, 2: POLISH });
    });

    it('should list a message without a preview when the preview FETCH fails', async () => {
      listPage(alternative);
      serveSections({ 1: { 1: BASE64_UTF8 } }, ['1']);

      expect(await previewsById()).toEqual({ 1: undefined });
    });

    // Some servers ignore the partial FETCH and send the whole part; only the asked-for octets
    // may be decoded, or a preview costs as much as reading the message.
    it.each([
      [2045, 'Text 1'],
      [2100, undefined],
    ])(
      'should decode only the first 4096 octets when the server sends the whole part (text after %i blank lines → %s)',
      async (blankLines, preview) => {
        listPage(plainSinglePart);
        serveSections({ 1: { TEXT: `${'\r\n'.repeat(blankLines)}Text 123456789` } }, [], {
          ignorePartial: true,
        });

        expect(await previewsById()).toEqual({ 1: preview });
      },
    );

    // A literal over the connection ceiling fails the FETCH at that message: what came before stays.
    it('should keep the previews answered before the preview FETCH failed at a later message', async () => {
      listPage(plainSinglePart, plainSinglePart, plainSinglePart);
      serveSections(
        { 1: { TEXT: 'First message' }, 2: { TEXT: 'Second' }, 3: { TEXT: 'Third message' } },
        [],
        { failAtUid: 2 },
      );

      expect(await previewsById()).toEqual({ 1: 'First message', 2: undefined, 3: undefined });
    });
  });
});
