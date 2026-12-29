import {
  createMockConnectionManager,
  createMockImapClient,
  fetchServesRows,
  requireUidRange,
} from '../test-support/imap-client-fake.js';
import type { Lister } from '../test-support/imap-listing.js';
import { listedMessage, listers } from '../test-support/imap-listing.js';
import {
  message,
  mixed,
  parsedBodystructure,
  text as plainText,
} from '../test-support/imap-wire-structure.js';
import ImapService from './imap.service.js';
import { EMBEDDED_HEADERS_MAX_BYTES, PREVIEW_PART_MAX_BYTES } from './imap-mime.js';

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    service = new ImapService(createMockConnectionManager(client));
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
    const forwarded = (disposition?: 'inline' | 'attachment') =>
      mixed(message(plainText('quoted-printable'), disposition));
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
          { key: 'TEXT', start: 0, maxLength: PREVIEW_PART_MAX_BYTES },
          { key: '1', start: 0, maxLength: PREVIEW_PART_MAX_BYTES },
        ],
        sent: { 1: PREVIEW_PART_MAX_BYTES, 2: PREVIEW_PART_MAX_BYTES },
      });
    });

    it('should still ask for 4096 octets from a server that sends the whole part', async () => {
      listPage(plainSinglePart);
      const server = serveSections({ 1: { TEXT: `Large ${'x'.repeat(8192)}` } }, [], {
        ignorePartial: true,
      });

      await previewsById();

      expect(server.asked).toEqual([{ key: 'TEXT', start: 0, maxLength: PREVIEW_PART_MAX_BYTES }]);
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
