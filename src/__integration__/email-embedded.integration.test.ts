import type { TestServices } from './helpers/index.js';
import {
  buildTestAccount,
  createTestServices,
  seedEmail,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

const POLISH = 'zażółć gęślą jaźń';

/** A message as a mail client forwards it: its own headers, then the body in quoted-printable. */
const FORWARDED = [
  'From: original@localhost',
  'To: test@localhost',
  'Subject: The original',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Forwarded: za=C5=BC=C3=B3=C5=82=C4=87 g=C4=99=C5=9Bl=C4=85 ja=C5=BA=C5=84',
  '',
].join('\r\n');

describe('Embedded message/rfc822 text', () => {
  let services: TestServices;

  beforeAll(() => {
    services = createTestServices(buildTestAccount());
  });

  async function deliver(subject: string, extra: Parameters<typeof seedEmail>[0]) {
    await seedEmail({ subject, omitText: true, ...extra });
    await waitForDelivery(subject);
    const found = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
    return found.items[0];
  }

  /**
   * The forwarded message after a PDF, so that the message is multipart/mixed and the forwarded
   * one is part 2. A message that is nothing but a message/rfc822 part has no section to fetch.
   */
  const forwarded = (contentDisposition: 'inline' | 'attachment') => ({
    attachments: [
      { filename: 'note.pdf', contentType: 'application/pdf', content: '%PDF-1.4' },
      {
        filename: 'forwarded.eml',
        contentType: 'message/rfc822',
        content: FORWARDED,
        contentDisposition,
      },
    ],
  });

  it('should read the decoded text of a message that is only a forwarded message', async () => {
    const listed = await deliver('Embedded inline body', forwarded('inline'));

    const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, listed.id);

    expect(email.bodyText?.trim()).toBe(`Forwarded: ${POLISH}`);
  });

  it('should preview the forwarded text of a message that is only a forwarded message', async () => {
    const listed = await deliver('Embedded inline preview', forwarded('inline'));

    expect(listed.preview).toBe(`Forwarded: ${POLISH}`);
  });

  it('should keep the text of the message itself over a forwarded one', async () => {
    const listed = await deliver('Embedded beside text', {
      ...forwarded('inline'),
      omitText: false,
      text: 'Look at this',
    });

    const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, listed.id);

    expect(email.bodyText).toBe('Look at this');
  });

  it('should list an attachment message/rfc822 and leave its text out of the body', async () => {
    const listed = await deliver('Embedded as attachment', forwarded('attachment'));

    const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, listed.id);

    expect([
      listed.hasAttachments,
      listed.preview,
      email.bodyText,
      email.attachments.map((a) => a.mimeType),
    ]).toEqual([true, undefined, undefined, ['application/pdf', 'message/rfc822']]);
  });
});
