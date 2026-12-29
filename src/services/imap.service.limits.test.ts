import { Readable } from 'node:stream';

import {
  createMockConnectionManager,
  createMockImapClient,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import { MIB, meteredPart } from '../test-support/imap-part-stream.js';
import { parsedBodystructure } from '../test-support/imap-wire-structure.js';
import ImapService, { TEXT_PART_MAX_BYTES, TEXT_PART_TRUNCATED_NOTE } from './imap.service.js';
import { EMBEDDED_HEADERS_MAX_BYTES } from './imap-mime.js';

const FALLBACK_SOURCE_BYTES = 65_536;

/** A single-part text/plain message as imapflow fetches it for get_email. */
const plainMessage = {
  uid: 10,
  envelope: { subject: 'Large', from: [{ address: 'sender@example.com' }] },
  flags: new Set<string>(),
  bodyStructure: { type: 'text/plain', encoding: '7bit', size: 0 },
};

describe('ImapService part ceilings', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    service = new ImapService(createMockConnectionManager(client));
  });

  const textReaders = [
    ['getEmail', async (svc: ImapService) => (await svc.getEmail('test', '10')).bodyText],
    [
      'getArrivalData',
      async (svc: ImapService) =>
        (await svc.getArrivalData('test', '10', 'INBOX', { includeBody: true })).bodyText,
    ],
  ] as const;

  describe('text parts', () => {
    it.each(textReaders)(
      'should cut a text part at the ceiling and say so in %s',
      async (_name, read) => {
        fetchOneByUid(client, plainMessage);
        client.download.mockResolvedValue({
          content: meteredPart(TEXT_PART_MAX_BYTES + 3 * MIB).stream,
        });

        expect(await read(service)).toBe(
          `${'a'.repeat(TEXT_PART_MAX_BYTES)}${TEXT_PART_TRUNCATED_NOTE}`,
        );
      },
    );

    it('should end a cut text part with the note a reader sees', async () => {
      fetchOneByUid(client, plainMessage);
      client.download.mockResolvedValue({ content: meteredPart(TEXT_PART_MAX_BYTES + 1).stream });

      const { bodyText } = await service.getEmail('test', '10');

      expect(bodyText?.slice(TEXT_PART_MAX_BYTES)).toBe(
        '\n\n… (text part cut at 8388608 bytes when downloaded)',
      );
    });

    // A server that ignores the partial FETCH imapflow asks for keeps streaming; the read must end.
    it.each(textReaders)(
      'should stop pulling a text part from the server soon after the ceiling in %s',
      async (_name, read) => {
        fetchOneByUid(client, plainMessage);
        const part = meteredPart(TEXT_PART_MAX_BYTES + 8 * MIB);
        client.download.mockResolvedValue({ content: part.stream });

        await read(service);

        expect(part.produced()).toBeLessThanOrEqual(TEXT_PART_MAX_BYTES + 2 * MIB);
      },
    );

    // imapflow honours maxBytes by fetching no further chunks once that many bytes are out.
    it('should ask imapflow to stop one byte past the text ceiling', async () => {
      fetchOneByUid(client, plainMessage);
      let produced = () => 0;
      client.download.mockImplementation(
        async (_uid: string, _part: string, options?: { maxBytes?: number }) => {
          const part = meteredPart(
            Math.min(TEXT_PART_MAX_BYTES + 8 * MIB, options?.maxBytes ?? Infinity),
          );
          produced = part.produced;
          return { content: part.stream };
        },
      );

      await service.getEmail('test', '10');

      expect(produced()).toBe(TEXT_PART_MAX_BYTES + 1);
    });

    it.each(textReaders)(
      'should return a text part exactly at the ceiling whole and without a note in %s',
      async (_name, read) => {
        fetchOneByUid(client, plainMessage);
        client.download.mockResolvedValue({ content: meteredPart(TEXT_PART_MAX_BYTES).stream });

        expect(await read(service)).toBe('a'.repeat(TEXT_PART_MAX_BYTES));
      },
    );

    // A message/rfc822 part is fetched whole, the header block of the message inside it first, so
    // the headers get a window of their own and the text after them the same ceiling as any other.
    describe('the text of an embedded message', () => {
      const HEADERS = 'Subject: Original\r\nContent-Type: text/plain\r\n\r\n';

      async function forwardedMessage() {
        fetchOneByUid(client, {
          ...plainMessage,
          bodyStructure: await parsedBodystructure({
            type: 'multipart/mixed',
            parts: [{ type: 'message/rfc822', body: { type: 'text/plain', charset: 'utf-8' } }],
          }),
        });
      }

      /** What the server sends for the part: `headers`, then the metered body. */
      async function* section(headers: string, body: Readable) {
        yield Buffer.from(headers);
        yield* body;
      }

      it.each(textReaders)(
        'should cut the text of a message inside a message at the ceiling and say so in %s',
        async (_name, read) => {
          await forwardedMessage();
          client.download.mockResolvedValue({
            content: section(HEADERS, meteredPart(TEXT_PART_MAX_BYTES + 3 * MIB).stream),
          });

          expect(await read(service)).toBe(
            `${'a'.repeat(TEXT_PART_MAX_BYTES)}${TEXT_PART_TRUNCATED_NOTE}`,
          );
          expect(client.download.mock.calls[0]?.[1]).toBe('1');
        },
      );

      // Short of the window the part was read whole, and the text is still cut at its own ceiling.
      it.each(textReaders)(
        'should cut the text one byte over the ceiling although the part came whole in %s',
        async (_name, read) => {
          await forwardedMessage();
          client.download.mockResolvedValue({
            content: section(HEADERS, meteredPart(TEXT_PART_MAX_BYTES + 1).stream),
          });

          expect(await read(service)).toBe(
            `${'a'.repeat(TEXT_PART_MAX_BYTES)}${TEXT_PART_TRUNCATED_NOTE}`,
          );
        },
      );

      // The blank line is searched in the whole download (64 KiB plus the text ceiling), not
      // only in the first 64 KiB.
      it.each(textReaders)(
        'should read the text after a blank line inside the 64 KiB header allowance in %s',
        async (_name, read) => {
          await forwardedMessage();
          client.download.mockResolvedValue({
            content: section('Subject: Original\r\n\r\n', Readable.from([Buffer.from('hello')])),
          });

          expect(await read(service)).toBe('hello');
        },
      );

      it.each(textReaders)(
        'should read the text when the blank line sits past 64 KiB but inside the window in %s',
        async (_name, read) => {
          await forwardedMessage();
          // Past 64 KiB + 4096, so a search capped at the preview window would miss this blank line.
          const longHeaders = `X-Spam: ${'h'.repeat(EMBEDDED_HEADERS_MAX_BYTES + 8192)}\r\n\r\n`;
          client.download.mockResolvedValue({
            content: section(longHeaders, Readable.from([Buffer.from('hello')])),
          });

          expect(await read(service)).toBe('hello');
        },
      );

      it.each(textReaders)(
        'should return text exactly at the ceiling whole after a long header block in %s',
        async (_name, read) => {
          await forwardedMessage();
          const longHeaders = `X-Spam: ${'h'.repeat(EMBEDDED_HEADERS_MAX_BYTES - 2000)}\r\n\r\n`;
          client.download.mockResolvedValue({
            content: section(longHeaders, meteredPart(TEXT_PART_MAX_BYTES).stream),
          });

          expect(await read(service)).toBe('a'.repeat(TEXT_PART_MAX_BYTES));
        },
      );

      it('should ask imapflow to stop one byte past the headers and the ceiling, and read no further', async () => {
        await forwardedMessage();
        let produced = () => 0;
        let asked: number | undefined;
        client.download.mockImplementation(
          async (_uid: string, _part: string, options?: { maxBytes?: number }) => {
            asked = options?.maxBytes;
            const body = meteredPart(
              Math.min(
                TEXT_PART_MAX_BYTES + 8 * MIB,
                (options?.maxBytes ?? Infinity) - HEADERS.length,
              ),
            );
            produced = body.produced;
            return { content: section(HEADERS, body.stream) };
          },
        );

        await service.getEmail('test', '10');

        expect([asked, HEADERS.length + produced()]).toEqual([
          EMBEDDED_HEADERS_MAX_BYTES + TEXT_PART_MAX_BYTES + 1,
          EMBEDDED_HEADERS_MAX_BYTES + TEXT_PART_MAX_BYTES + 1,
        ]);
      });

      // No blank line in the download window: the text is left unread, and the read stops there.
      it.each(textReaders)(
        'should read no text from a header block that never ends within its window in %s',
        async (_name, read) => {
          await forwardedMessage();
          const part = meteredPart(EMBEDDED_HEADERS_MAX_BYTES + TEXT_PART_MAX_BYTES + 8 * MIB);
          client.download.mockResolvedValue({ content: section('', part.stream) });

          expect(await read(service)).toBeFalsy();
          expect(part.produced()).toBeLessThanOrEqual(
            EMBEDDED_HEADERS_MAX_BYTES + TEXT_PART_MAX_BYTES + 2 * MIB,
          );
        },
      );
    });

    it('should hold the text ceiling at four bytes per character of the HTML conversion cap', () => {
      // Two million UTF-8 characters take at most four bytes each; the HTML cut stays the first one.
      expect(TEXT_PART_MAX_BYTES).toBe(4 * 2 * MIB);
    });
  });

  // A message with no text leaf is read from its first 64 KiB of source; a server that ignores
  // the partial FETCH sends all of it, up to the literal ceiling.
  describe('source fallback', () => {
    const HEADER = 'Content-Type: text/plain\r\n\r\n';

    async function emailFromSource(sourceBytes: number, header = HEADER) {
      client.fetchOne
        .mockResolvedValueOnce({
          uid: 11,
          envelope: { subject: 'No text leaf', from: [{ address: 'a@example.com' }] },
          flags: new Set<string>(),
          headers: Buffer.from(header),
          bodyStructure: { type: 'application/octet-stream', disposition: 'attachment' },
        })
        .mockResolvedValueOnce({
          uid: 11,
          source: Buffer.from(`${header}${'a'.repeat(sourceBytes - header.length)}`),
        });
      return service.getEmail('test', '11');
    }

    async function bodyFromSource(sourceBytes: number) {
      return (await emailFromSource(sourceBytes)).bodyText;
    }

    it('should cut a source the server sent past 64 KiB and say so', async () => {
      expect(await bodyFromSource(FALLBACK_SOURCE_BYTES + 4 * MIB)).toBe(
        `${'a'.repeat(FALLBACK_SOURCE_BYTES - HEADER.length)}\n\n… (message source cut at 65536 bytes when downloaded)`,
      );
    });

    it('should cut an HTML source the server sent past 64 KiB and say so', async () => {
      const htmlHeader = 'Content-Type: text/html; charset=utf-8\r\n\r\n';
      const { bodyHtml } = await emailFromSource(FALLBACK_SOURCE_BYTES + MIB, htmlHeader);

      expect(bodyHtml).toBe(
        `${'a'.repeat(FALLBACK_SOURCE_BYTES - htmlHeader.length)}\n\n… (message source cut at 65536 bytes when downloaded)`,
      );
    });

    it('should return a source of exactly 64 KiB without a note', async () => {
      expect(await bodyFromSource(FALLBACK_SOURCE_BYTES)).toBe(
        'a'.repeat(FALLBACK_SOURCE_BYTES - HEADER.length),
      );
    });
  });
});
