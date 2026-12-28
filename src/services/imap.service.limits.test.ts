import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import parseImapResponse from 'imapflow/lib/handler/imap-parser';
import { formatMessageResponse } from 'imapflow/lib/tools';

import { attachmentNode, mixedStructure } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import { parsedBodystructure } from '../test-support/imap-wire-structure.js';
import ImapService, {
  EMBEDDED_HEADERS_MAX_BYTES,
  TEXT_PART_MAX_BYTES,
  TEXT_PART_TRUNCATED_NOTE,
} from './imap.service.js';

const FALLBACK_SOURCE_BYTES = 65_536;

const MIB = 1024 * 1024;

/**
 * A part body as imapflow streams it: `totalBytes` of "a" in 1 MiB chunks, produced only as the
 * reader pulls. `produced()` says how much the reader made the server send.
 */
function meteredPart(totalBytes: number) {
  let produced = 0;
  const stream = new Readable({
    read() {
      if (produced >= totalBytes) {
        this.push(null);
        return;
      }
      const size = Math.min(MIB, totalBytes - produced);
      produced += size;
      this.push(Buffer.alloc(size, 0x61));
    },
  });
  return { stream, produced: () => produced };
}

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

  describe('calendar parts', () => {
    const calendarNode = (part: string) => ({
      part,
      type: 'text/calendar',
      parameters: { method: 'REQUEST', charset: 'utf-8' },
      encoding: '7bit',
      size: 316,
      lineCount: 13,
    });

    // A cut calendar does not parse; the other parts of the message still do.
    it('should skip a calendar part over the text ceiling and return the others', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: {
          type: 'multipart/mixed',
          childNodes: [calendarNode('1'), calendarNode('2')],
        },
      });
      client.download.mockImplementation(async (_uid: string, part: string) => ({
        content:
          part === '1'
            ? meteredPart(TEXT_PART_MAX_BYTES + MIB).stream
            : Readable.from([Buffer.from('BEGIN:VCALENDAR')]),
      }));

      expect(await service.getCalendarParts('test', 'INBOX', '9')).toEqual(['BEGIN:VCALENDAR']);
    });

    it('should return a calendar part exactly at the text ceiling and skip one a byte over', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: {
          type: 'multipart/mixed',
          childNodes: [calendarNode('1'), calendarNode('2')],
        },
      });
      client.download.mockImplementation(async (_uid: string, part: string) => ({
        content: meteredPart(TEXT_PART_MAX_BYTES + (part === '1' ? 0 : 1)).stream,
      }));

      const parts = await service.getCalendarParts('test', 'INBOX', '9');

      expect(parts.map((text) => text.length)).toEqual([TEXT_PART_MAX_BYTES]);
    });
  });

  describe('downloadAttachment size', () => {
    const CAP = 16;

    it.each([
      ['missing', undefined],
      ['not a number', Number.NaN],
      ['negative', -1],
      ['fractional', 1.5],
      ['a string', '12'],
      ['unsafe', Number.MAX_SAFE_INTEGER + 2],
    ])('should refuse an attachment whose reported size is %s', async (_label, size) => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'a.bin', { size })),
      });
      downloadReturnsPartName(client);

      await expect(service.downloadAttachment('test', '9', 'INBOX', 'a.bin', CAP)).rejects.toThrow(
        'reports no valid size',
      );
    });

    // An empty attachment reports 0, which is a size; only a missing or impossible one is refused.
    it('should download an attachment whose reported size is 0', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'empty.txt', { size: 0 })),
      });
      client.download.mockResolvedValue({ content: Readable.from([]) });

      await expect(
        service.downloadAttachment('test', '9', 'INBOX', 'empty.txt', CAP),
      ).resolves.toMatchObject({
        size: 0,
      });
    });

    it('should not start a download for an attachment with no valid size', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'a.bin', { size: undefined })),
      });
      downloadReturnsPartName(client);

      await service.downloadAttachment('test', '9', 'INBOX', 'a.bin', CAP).catch(() => undefined);

      expect(client.download).not.toHaveBeenCalled();
    });

    // The reported size is the server's claim; the octets it streams are what would be returned.
    it('should refuse an attachment whose bytes outgrow the cap its reported size passed', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'a.bin', { size: 8 })),
      });
      const part = meteredPart(4 * MIB);
      client.download.mockResolvedValue({ content: part.stream });

      await expect(service.downloadAttachment('test', '9', 'INBOX', 'a.bin', MIB)).rejects.toThrow(
        'base64 form exceeds',
      );
    });

    it('should stop pulling an oversized attachment from the server soon after the cap', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'a.bin', { size: 8 })),
      });
      const part = meteredPart(16 * MIB);
      client.download.mockResolvedValue({ content: part.stream });

      await service.downloadAttachment('test', '9', 'INBOX', 'a.bin', MIB).catch(() => undefined);

      expect(part.produced()).toBeLessThanOrEqual(3 * MIB);
    });

    // 7bit is returned raw and base64-encoded by the tool: 12 bytes encode to 16 characters, 13 to
    // 20. The 18-byte cap is not a multiple of 4, so a rounded-up fit would let 13 through.
    it.each([
      [12, true],
      [13, false],
    ])(
      'should judge %i raw bytes against an 18-byte cap by their base64 form (allowed: %s)',
      async (bytes, allowed) => {
        fetchOneByUid(client, {
          uid: 9,
          bodyStructure: mixedStructure(
            attachmentNode('2', 'a.txt', { encoding: '7bit', size: bytes }),
          ),
        });
        client.download.mockResolvedValue({ content: Readable.from([Buffer.alloc(bytes, 0x61)]) });

        const download = service.downloadAttachment('test', '9', 'INBOX', 'a.txt', 18);

        await (allowed
          ? expect(download).resolves.toMatchObject({ size: bytes })
          : expect(download).rejects.toThrow('base64 form exceeds'));
      },
    );
  });

  // imapflow's parser stores Number(token) || 0, so a size token that is not a number reaches
  // the service as 0, a valid size: the download cap is then what bounds the bytes.
  describe('a BODYSTRUCTURE size token that is not a number', () => {
    const FETCH_LINE =
      '* 1 FETCH (UID 9 BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 13 1 NIL NIL NIL NIL)' +
      '("APPLICATION" "OCTET-STREAM" ("NAME" "a.bin") NIL NIL "7BIT" huge NIL ("ATTACHMENT" ("FILENAME" "a.bin")) NIL NIL)' +
      ' "MIXED" ("BOUNDARY" "b1") NIL NIL NIL))';

    /** The message imapflow's own parser and formatter build from that FETCH line. */
    async function parsedMessage() {
      return formatMessageResponse(
        await parseImapResponse(FETCH_LINE),
        {} as never,
        undefined,
        undefined,
      );
    }

    it('should reach the service as size 0', async () => {
      const message = await parsedMessage();

      expect(message.bodyStructure?.childNodes?.[1]?.size).toBe(0);
    });

    async function downloadParsed() {
      fetchOneByUid(client, { ...(await parsedMessage()), uid: 9 });
      const part = meteredPart(16 * MIB);
      client.download.mockResolvedValue({ content: part.stream });
      const error = await service.downloadAttachment('test', '9', 'INBOX', 'a.bin', 16).then(
        () => undefined,
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      return { error, produced: part.produced() };
    }

    it('should refuse the attachment once its bytes pass what the cap allows', async () => {
      const { error } = await downloadParsed();

      expect(error).toContain('is over 12 bytes, so its base64 form exceeds');
    });

    it('should stop reading the attachment soon after the cap', async () => {
      const { produced } = await downloadParsed();

      expect(produced).toBeLessThanOrEqual(2 * MIB);
    });
  });

  describe('saveEmailAttachments size', () => {
    async function savedNames(structure: object, destDir: string) {
      fetchOneByUid(client, { uid: 9, bodyStructure: structure });
      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', destDir, {
        maxSizeBytes: MIB,
      });
      return saved.map((entry) => entry.filename);
    }

    it('should skip an attachment with no valid size and save the others', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mailoo-limits-'));
      try {
        downloadReturnsPartName(client);
        const names = await savedNames(
          mixedStructure(
            attachmentNode('2', 'nosize.bin', { size: undefined }),
            attachmentNode('3', 'ok.bin', { size: 14 }),
          ),
          dir,
        );

        expect(names).toEqual(['ok.bin']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    // save-all writes the bytes themselves, so the cap holds for them, not their base64 form.
    it('should save an attachment of exactly the cap in bytes and skip one a byte over', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mailoo-limits-'));
      try {
        client.download.mockImplementation(async (_uid: string, part: string) => ({
          content: meteredPart(MIB + (part === '2' ? 0 : 1)).stream,
        }));
        const names = await savedNames(
          mixedStructure(
            attachmentNode('2', 'at-cap.bin', { encoding: '7bit', size: 8 }),
            attachmentNode('3', 'over.bin', { encoding: '7bit', size: 8 }),
          ),
          dir,
        );

        expect(names).toEqual(['at-cap.bin']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('should skip an attachment whose bytes outgrow the cap and save the others', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mailoo-limits-'));
      try {
        client.download.mockImplementation(async (_uid: string, part: string) => ({
          content:
            part === '2' ? meteredPart(4 * MIB).stream : Readable.from([Buffer.from('fits')]),
        }));
        const names = await savedNames(
          mixedStructure(
            attachmentNode('2', 'liar.bin', { size: 8 }),
            attachmentNode('3', 'ok.bin', { size: 8 }),
          ),
          dir,
        );

        expect(names).toEqual(['ok.bin']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
