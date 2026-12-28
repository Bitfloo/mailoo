import type { SendMailOptions } from 'nodemailer';
import addressparser from 'nodemailer/lib/addressparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { AccountConfig } from '../types/index.js';

// Each IMAP envelope entry already represents one mailbox. Parsing a joined list can
// silently drop a recipient or turn one entry into several delivery addresses.
function mailboxes(field: string, addresses?: string[]) {
  return addresses?.map((address, index) => {
    const [mailbox] = addressparser(address);
    if (mailbox?.address !== address) {
      throw new Error(`Invalid ${field} recipient at position ${index + 1}.`);
    }
    return mailbox;
  });
}

export function messageAddresses(
  account: Pick<AccountConfig, 'email' | 'fullName'>,
  { to, cc, bcc }: { to: string[]; cc?: string[]; bcc?: string[] },
): Pick<SendMailOptions, 'from' | 'to' | 'cc' | 'bcc'> {
  return {
    from: { name: account.fullName ?? '', address: account.email },
    to: mailboxes('To', to),
    cc: mailboxes('Cc', cc),
    bcc: mailboxes('Bcc', bcc),
  };
}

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
