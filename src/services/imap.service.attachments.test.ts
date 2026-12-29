import { Readable } from 'node:stream';

import { delimitUntrusted as fenced } from '../safety/untrusted-content.js';
import {
  attachmentNode,
  mixedStructure,
  singlePartAttachment,
  twinAttachmentStructure,
  withoutPartNumbers,
} from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
  rejectCommandsDuringFetch,
} from '../test-support/imap-client-fake.js';
import ImapService from './imap.service.js';

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    service = new ImapService(createMockConnectionManager(client));
  });

  // imapflow sets dispositionParameters whenever Content-Disposition carries any
  // parameter, so a lone size= must not hide the name in the Content-Type.
  const dispositionsWithoutFilename = [
    { label: 'only a size parameter', dispositionParameters: { size: '16' } },
    { label: 'an empty parameter list', dispositionParameters: {} },
  ];

  describe('getArrivalData', () => {
    it.each(dispositionsWithoutFilename)(
      'should name an attachment by its Content-Type name when the disposition has $label',
      async ({ dispositionParameters }) => {
        fetchOneByUid(client, {
          uid: 9,
          bodyStructure: mixedStructure(
            attachmentNode('2', 'a.pdf', { type: 'application/pdf', dispositionParameters }),
          ),
        });

        const { attachmentNames: attachments } = await service.getArrivalData(
          'test',
          '9',
          'INBOX',
          { includeBody: false },
        );

        expect(attachments).toEqual([{ filename: 'a.pdf', mime: 'application/pdf' }]);
      },
    );

    // RFC 2183 defines filename on Content-Disposition; some mailers repeat one in the Content-Type.
    it('should prefer the disposition filename over a Content-Type filename', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'report.pdf', {
            type: 'application/pdf',
            parameters: { filename: 'scan-0042.pdf' },
          }),
        ),
      });

      const { attachmentNames: attachments } = await service.getArrivalData('test', '9', 'INBOX', {
        includeBody: false,
      });

      expect(attachments).toEqual([{ filename: 'report.pdf', mime: 'application/pdf' }]);
    });

    it('should name an attachment unnamed when neither header carries a name', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'a.pdf', {
            type: 'application/pdf',
            parameters: undefined,
            dispositionParameters: undefined,
          }),
        ),
      });

      const { attachmentNames: attachments } = await service.getArrivalData('test', '9', 'INBOX', {
        includeBody: false,
      });

      expect(attachments).toEqual([{ filename: 'unnamed', mime: 'application/pdf' }]);
    });
  });

  describe('downloadAttachment', () => {
    it('should reject a filename two attachments share and list their MIME parts', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: twinAttachmentStructure('a.txt'),
      });
      downloadReturnsPartName(client);

      await expect(service.downloadAttachment('test', '9', 'INBOX', 'a.txt')).rejects.toThrow(
        `Attachment name ${fenced('a.txt')} matches 2 attachments in email 9 (MIME parts 2, 3)`,
      );
    });

    it.each([
      { structure: twinAttachmentStructure('a.txt', 'b.txt'), available: fenced('a.txt, b.txt') },
      { structure: mixedStructure(), available: 'none' },
    ])(
      'should list the available attachments ($available) when no attachment has the name',
      async ({ structure, available }) => {
        fetchOneByUid(client, { uid: 9, bodyStructure: structure });
        downloadReturnsPartName(client);

        await expect(service.downloadAttachment('test', '9', 'INBOX', 'c.txt')).rejects.toThrow(
          `Attachment ${fenced('c.txt')} not found. Available: ${available}`,
        );
      },
    );

    it('should say the email is not in the mailbox when fetchOne finds no message', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') });
      downloadReturnsPartName(client);

      await expect(service.downloadAttachment('test', '8', 'INBOX', 'a.txt')).rejects.toThrow(
        'Email 8 not found in INBOX',
      );
    });

    // Content-Disposition: attachment with no parameters; the name is then
    // only in the Content-Type name parameter.
    it('should find an attachment by its Content-Type name when the disposition has no parameters', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'a.pdf', {
            type: 'application/pdf',
            dispositionParameters: undefined,
          }),
        ),
      });
      downloadReturnsPartName(client);

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'a.pdf');

      expect(Buffer.from(result.contentBase64, 'base64').toString()).toBe('body-of-part-2');
    });

    it.each(dispositionsWithoutFilename)(
      'should find an attachment by its Content-Type name when the disposition has $label',
      async ({ dispositionParameters }) => {
        fetchOneByUid(client, {
          uid: 9,
          bodyStructure: mixedStructure(
            attachmentNode('2', 'a.pdf', { type: 'application/pdf', dispositionParameters }),
          ),
        });
        downloadReturnsPartName(client);

        const result = await service.downloadAttachment('test', '9', 'INBOX', 'a.pdf');

        expect(Buffer.from(result.contentBase64, 'base64').toString()).toBe('body-of-part-2');
      },
    );

    it('should download the MIME part of a filename that matches once', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: twinAttachmentStructure('a.txt', 'b.txt'),
      });
      downloadReturnsPartName(client);

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'b.txt');

      expect(Buffer.from(result.contentBase64, 'base64').toString()).toBe('body-of-part-3');
    });

    // The size is what was downloaded, not the encoded BODYSTRUCTURE size (16 here).
    it('should return the size of the downloaded content', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') });
      downloadReturnsPartName(client);

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'b.txt');

      expect(result.size).toBe('body-of-part-3'.length);
    });

    // A large part arrives as many stream chunks; the GreenMail fixtures arrive as one.
    it('should return every chunk of a part delivered in several chunks', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') });
      client.download.mockResolvedValue({
        meta: { contentType: 'text/plain' },
        content: Readable.from([Buffer.from('ab'), Buffer.from('cd')]),
      });

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'b.txt');

      expect(result.contentBase64).toBe('YWJjZA==');
    });

    // imapflow numbers every child part. A structure that arrives without those
    // numbers must be numbered the same way, or the download reads another part.
    it('should number attachment parts by position when the structure has none', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: withoutPartNumbers(twinAttachmentStructure('a.txt', 'b.txt')),
      });
      downloadReturnsPartName(client);

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'b.txt');

      expect(Buffer.from(result.contentBase64, 'base64').toString()).toBe('body-of-part-3');
    });

    it('should number a nested attachment by its dotted path when the structure has none', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: withoutPartNumbers({
          type: 'multipart/mixed',
          childNodes: [
            {
              type: 'multipart/related',
              childNodes: [
                { part: '1.1', type: 'text/html', encoding: '7bit', size: 40, lineCount: 1 },
                attachmentNode('1.2', 'logo.png', { type: 'image/png' }),
              ],
            },
            attachmentNode('2', 'terms.pdf', { type: 'application/pdf' }),
          ],
        }),
      });
      downloadReturnsPartName(client);

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'logo.png');

      expect(Buffer.from(result.contentBase64, 'base64').toString()).toBe('body-of-part-1.2');
    });

    it('should refuse an attachment a byte over the size limit', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'big.txt', { size: 21 })),
      });
      downloadReturnsPartName(client);

      await expect(service.downloadAttachment('test', '9', 'INBOX', 'big.txt', 20)).rejects.toThrow(
        /exceeds/,
      );
    });

    // 'body-of-part-2' is 14 bytes, whose base64 form is 20 characters: the cap must hold both.
    it('should download an attachment exactly at the size limit', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'edge.txt', { size: 20 })),
      });
      downloadReturnsPartName(client);

      const result = await service.downloadAttachment('test', '9', 'INBOX', 'edge.txt', 20);

      expect(Buffer.from(result.contentBase64, 'base64').toString()).toBe('body-of-part-2');
    });

    it.each([
      ['refuse an attachment a byte over', 5 * 1024 * 1024 + 1, false],
      ['download an attachment exactly at', 5 * 1024 * 1024, true],
    ])('should %s the 5 MiB default cap', async (_, size, allowed) => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'scan.pdf', { size })),
      });
      downloadReturnsPartName(client);

      const download = service.downloadAttachment('test', '9', 'INBOX', 'scan.pdf');

      await (allowed
        ? expect(download).resolves.toMatchObject({ filename: 'scan.pdf' })
        : expect(download).rejects.toThrow('exceeds 5MB'));
    });

    // The cap bounds the base64 response, so it compares the size the server reports. Were it
    // to switch to the decoded estimate, 5 MiB + 1 encoded bytes would pass as about 3.7MB.
    it.each([
      [
        '5 MiB + 1 byte of base64',
        { size: 5 * 1024 * 1024 + 1 },
        `Attachment ${fenced('scan.pdf')} is ~3.7MB (5.0MB encoded), exceeds 5MB limit`,
      ],
      [
        '17 MiB of base64',
        { size: 17 * 1024 * 1024 },
        `Attachment ${fenced('scan.pdf')} is ~12.4MB (17.0MB encoded), exceeds 5MB limit`,
      ],
      // 5.38 MiB encoded: rounding says 5.4, truncation 5.3.
      [
        '5 MiB + 400000 bytes of base64',
        { size: 5 * 1024 * 1024 + 400_000 },
        `Attachment ${fenced('scan.pdf')} is ~3.9MB (5.4MB encoded), exceeds 5MB limit`,
      ],
      // get_email shows no estimate for a part that is not base64, so neither does the refusal.
      [
        '5 MiB + 600000 bytes of 7bit',
        { size: 5 * 1024 * 1024 + 600_000, encoding: '7bit' },
        `Attachment ${fenced('scan.pdf')} is 5.6MB encoded, exceeds 5MB limit`,
      ],
    ])('should name the encoded size in the refusal of %s', async (_, overrides, message) => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'scan.pdf', overrides)),
      });
      downloadReturnsPartName(client);

      await expect(
        service.downloadAttachment('test', '9', 'INBOX', 'scan.pdf'),
      ).rejects.toMatchObject({ message });
    });

    // An empty part number downloads BODY[], the whole message, as the attachment.
    it('should refuse a single-part attachment that has no MIME part number', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: singlePartAttachment });
      downloadReturnsPartName(client);

      await expect(service.downloadAttachment('test', '9', 'INBOX', 'a.pdf')).rejects.toThrow(
        `Could not locate MIME part for ${fenced('a.pdf')}`,
      );
    });

    // imapflow's download resolves {} when it gets no body back for the part.
    it('should say the download failed when the part has no content', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') });
      client.download.mockResolvedValue({});

      await expect(service.downloadAttachment('test', '9', 'INBOX', 'b.txt')).rejects.toThrow(
        `Failed to download attachment ${fenced('b.txt')}`,
      );
    });

    // imapflow runs one command at a time: a command sent inside an open FETCH never starts.
    it('should issue no command while a FETCH is open', async () => {
      const message = { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') };
      fetchOneByUid(client, message);
      downloadReturnsPartName(client);
      const issuedDuringFetch = rejectCommandsDuringFetch(client, [message]);

      await service.downloadAttachment('test', '9', 'INBOX', 'b.txt');

      expect(issuedDuringFetch).toEqual([]);
    });

    // A lock left held makes every later call on the account wait out the lock timeout.
    it('should release the mailbox lock once after downloading', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') });
      downloadReturnsPartName(client);

      await service.downloadAttachment('test', '9', 'INBOX', 'b.txt');

      expect(client._releaseFn).toHaveBeenCalledTimes(1);
    });
  });
});
