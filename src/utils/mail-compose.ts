/**
 * Compile a nodemailer mail object into an RFC 822 buffer (RFC 2047 headers).
 */

import MailComposer from 'nodemailer/lib/mail-composer';

/** nodemailer leaves Bcc out of what it builds. `keepBcc` is for a message that is stored, not sent. */
export default async function compileRfc822(
  mail: Record<string, unknown>,
  { keepBcc = false }: { keepBcc?: boolean } = {},
): Promise<Buffer> {
  const node = new MailComposer(mail).compile();
  node.keepBcc = keepBcc;
  const built: unknown = await node.build();
  if (Buffer.isBuffer(built)) return built;
  if (typeof built === 'string') return Buffer.from(built);
  throw new Error('MailComposer.build() did not return a Buffer');
}
