import { attachmentNode, mixedStructure } from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
} from '../test-support/imap-client-fake.js';
import ImapService, { decodedBase64Size } from './imap.service.js';

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    service = new ImapService(createMockConnectionManager(client));
  });

  describe('getEmail attachment sizes', () => {
    const REPORTED_BASE64_SIZE = 273_684;
    const DECODED_SIZE = 200_000;

    async function attachmentsOf(...nodes: object[]) {
      fetchOneByUid(client, {
        uid: 9,
        envelope: { subject: 'Sizes', from: [{ address: 'sender@example.com' }] },
        flags: new Set<string>(),
        bodyStructure: mixedStructure(...nodes),
      });
      downloadReturnsPartName(client);
      return (await service.getEmail('test', '9')).attachments;
    }

    // BODYSTRUCTURE of the 200000-byte file GreenMail received from nodemailer.
    const greenMailBin = () =>
      attachmentNode('2', 'próbka-ąę.bin', {
        type: 'application/octet-stream',
        size: REPORTED_BASE64_SIZE,
      });

    // No valid size is refused for download; get_email still lists the part, at 0.
    it.each([
      ['missing', undefined],
      ['not a number', Number.NaN],
      ['negative', -1],
    ])('should list an attachment whose reported size is %s at size 0', async (_label, size) => {
      const attachments = await attachmentsOf(
        attachmentNode('2', 'a.txt', { encoding: '7bit', size }),
      );

      expect(attachments).toStrictEqual([{ filename: 'a.txt', mimeType: 'text/plain', size: 0 }]);
    });

    it('should report the decoded size of a base64 attachment and flag it as an estimate', async () => {
      const attachments = await attachmentsOf(greenMailBin());

      expect(attachments).toStrictEqual([
        {
          filename: 'próbka-ąę.bin',
          mimeType: 'application/octet-stream',
          size: DECODED_SIZE,
          sizeIsEstimate: true,
        },
      ]);
    });

    it('should keep the reported size, without an estimate flag, for 7bit and quoted-printable parts', async () => {
      const attachments = await attachmentsOf(
        greenMailBin(),
        attachmentNode('3', 'notes.txt', { encoding: '7bit', size: 34 }),
        attachmentNode('4', 'quoted.txt', { encoding: 'quoted-printable', size: 2048 }),
      );

      expect(attachments).toStrictEqual([
        {
          filename: 'próbka-ąę.bin',
          mimeType: 'application/octet-stream',
          size: DECODED_SIZE,
          sizeIsEstimate: true,
        },
        { filename: 'notes.txt', mimeType: 'text/plain', size: 34 },
        { filename: 'quoted.txt', mimeType: 'text/plain', size: 2048 },
      ]);
    });

    // imapflow leaves `encoding` unset for a NIL BODYSTRUCTURE field, and RFC 2045 section 6.1
    // makes 7bit the default, so the reported size is already the decoded size.
    it('should keep the reported size, without an estimate flag, for an attachment with no transfer encoding', async () => {
      const node = attachmentNode('2', 'plain.txt', { size: 2048 });
      const nodeWithoutEncoding = Object.fromEntries(
        Object.entries(node).filter(([key]) => key !== 'encoding'),
      );

      const attachments = await attachmentsOf(nodeWithoutEncoding);

      expect(attachments).toStrictEqual([
        { filename: 'plain.txt', mimeType: 'text/plain', size: 2048 },
      ]);
    });

    // Only base64 inflates a part by a fixed factor. A guard that matched "not 7bit" would shrink these.
    it.each(['8bit', 'binary', 'quoted-printable'])(
      'should keep the reported size without an estimate flag for an attachment encoded as %s',
      async (encoding) => {
        const attachments = await attachmentsOf(
          attachmentNode('2', 'raw.dat', { encoding, size: 2048 }),
        );

        expect(attachments).toStrictEqual([
          { filename: 'raw.dat', mimeType: 'text/plain', size: 2048 },
        ]);
      },
    );
  });
});

// Mail clients wrap base64 at 76 characters and end each line with CRLF (RFC 2045 section 6.8),
// so every 57 decoded bytes occupy 78 octets in the part BODYSTRUCTURE sizes.
describe('decodedBase64Size', () => {
  /**
   * Measured, not derived: for every n in 1..20000, decodedBase64Size(S) - n is in -1..2
   * when S is the 76-column CRLF-wrapped length without a trailing CRLF (what nodemailer
   * writes) and in 0..3 with one. 3 is the widest observed error and no wider: n = 1 with
   * a trailing CRLF gives S = 6, which rounds to 4 (error 3) but would ceil to 5.
   */
  const ESTIMATE_TOLERANCE_BYTES = 3;

  /** Matches nodemailer's body byte for byte for the sizes below (measured against its MIME output). */
  function mimeBase64Length(content: Buffer, trailingCrlf: boolean): number {
    const wrapped = content.toString('base64').replace(/.{76}(?=.)/g, '$&\r\n');
    return Buffer.byteLength(trailingCrlf ? `${wrapped}\r\n` : wrapped);
  }

  const bytesOf = (n: number) =>
    Buffer.from(Uint8Array.from({ length: n }, (_, i) => (i * 131 + 7) % 256));

  const cases = [1, 2, 3, 57, 58, 200_000].flatMap((n) => [
    { n, trailingCrlf: false, label: 'without' },
    { n, trailingCrlf: true, label: 'with' },
  ]);

  it.each(cases)(
    'should estimate $n decoded bytes within tolerance from a 76-column body $label a trailing CRLF',
    ({ n, trailingCrlf }) => {
      const encoded = mimeBase64Length(bytesOf(n), trailingCrlf);

      expect(Math.abs(decodedBase64Size(encoded) - n)).toBeLessThanOrEqual(
        ESTIMATE_TOLERANCE_BYTES,
      );
    },
  );

  it.each([
    ['the size GreenMail reports for 200000 bytes sent by nodemailer', 273_684, 200_000],
    ['base64 written without line breaks, which comes out low', 266_668, 194_873],
    ['a fraction above one half, rounded up', 76, 56],
    ['a fraction below one half, rounded down', 80, 58],
    ['an empty part', 0, 0],
  ])('should map %s: %i encoded to %i decoded', (_, encoded, decoded) => {
    expect(decodedBase64Size(encoded)).toBe(decoded);
  });
});
