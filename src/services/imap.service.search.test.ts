import { unreadableSearchAnswer } from '../test-support/fake-imapflow.js';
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

  describe.each(listers)('%s invalid dates', (_, list) => {
    describe.each(['since', 'before'] as const)('%s filter', (filter) => {
      it.each([
        '31.12.2020',
        'last week',
        '2026-13-01',
        'today-7',
        '2026-02-29',
        '03/04/2026',
        '2026-02-30T12:00Z',
        '',
      ])('should refuse "%s" before SEARCH', async (value) => {
        const { error } = await list(service, { [filter]: value }).then(
          () => ({ error: 'listed' }),
          (err: unknown) => ({ error: (err as Error).message }),
        );

        expect({ error, searches: client.search.mock.calls.length }).toEqual({
          error: `${filter} must be an ISO 8601 date such as 2026-10-01, got "${value}"`,
          searches: 0,
        });
      });
    });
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
});
