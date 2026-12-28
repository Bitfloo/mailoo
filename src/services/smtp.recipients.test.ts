/**
 * Check the RCPT commands a real nodemailer transport issues because the recipient list
 * it is handed is not necessarily the one it uses.
 */

import ConnectionManager from '../connections/manager.js';
import RateLimiter from '../safety/rate-limiter.js';
import { startFakeSmtp } from '../test-support/fake-mail-servers.js';
import type { AccountConfig, Email } from '../types/index.js';
import type ImapService from './imap.service.js';
import SmtpService from './smtp.service.js';

vi.mock('../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

const original: Email = {
  id: '9',
  subject: 'Order 1042',
  from: { name: 'Shop', address: 'noreply@shop.example' },
  to: [{ address: 'me@example.com' }],
  date: '2026-10-01T08:00:00.000Z',
  seen: true,
  flagged: false,
  answered: false,
  hasAttachments: false,
  labels: [],
  messageId: '<order-1042@shop.example>',
  bodyText: 'Your order has shipped.',
  attachments: [],
  headers: {},
};

/** The service over a real connection manager, with `email` as the stored message or draft. */
async function serviceFor(email: Email, refuse: string[] = []) {
  const smtp = await startFakeSmtp(refuse);
  const server = { host: '127.0.0.1', tls: false, starttls: false, verifySsl: false };
  const account: AccountConfig = {
    name: 'test',
    email: 'me@example.com',
    username: 'me@example.com',
    password: 'not-a-secret',
    imap: { ...server, port: 1 },
    smtp: { ...server, port: smtp.port },
  };
  const connections = new ConnectionManager([account]);
  onTestFinished(async () => {
    await connections.closeAll();
    await smtp.close();
  });
  const deleted: number[] = [];
  const imap = {
    getEmail: async () => email,
    fetchDraft: async () => ({ mailbox: 'Drafts', uidValidity: '123', email, files: [] }),
    deleteDraft: async (_account: string, id: number) => {
      deleted.push(id);
    },
  } as unknown as ImapService;
  const service = new SmtpService(connections, new RateLimiter(), imap, false);
  return { service, recipients: smtp.recipients, deleted };
}

async function repliedTo(email: Email, replyAll: boolean): Promise<string[]> {
  const { service, recipients } = await serviceFor(email);
  await service.replyToEmail('test', { emailId: '9', body: 'Thanks', replyAll });
  return recipients;
}

describe('reply recipients', () => {
  it('should reply to From when the message has no Reply-To', async () => {
    expect(await repliedTo(original, false)).toEqual(['noreply@shop.example']);
  });

  // A contact form or shop sends from an address nobody reads and names the person in Reply-To.
  it('should reply to every Reply-To address instead of From', async () => {
    const email = {
      ...original,
      replyTo: [{ address: 'support@shop.example' }, { address: 'orders@shop.example' }],
    };
    expect(await repliedTo(email, false)).toEqual(['support@shop.example', 'orders@shop.example']);
  });

  it('should leave the account itself out of a reply-all when its address is written in another case', async () => {
    const email = {
      ...original,
      to: [{ address: 'Me@Example.com' }, { address: 'colleague@example.com' }],
      cc: [{ address: 'ME@example.com' }, { address: 'boss@example.com' }],
    };
    expect(await repliedTo(email, true)).toEqual([
      'noreply@shop.example',
      'colleague@example.com',
      'boss@example.com',
    ]);
  });

  it('should report each reply-all recipient once when an address is in To and Cc', async () => {
    const { service } = await serviceFor({
      ...original,
      to: [{ address: 'me@example.com' }, { address: 'colleague@example.com' }],
      cc: [
        { address: 'Colleague@example.com' },
        { address: 'noreply@shop.example' },
        { address: 'boss@example.com' },
      ],
    });
    const result = await service.replyToEmail('test', {
      emailId: '9',
      body: 'Thanks',
      replyAll: true,
    });
    expect(result.recipients).toEqual([
      'noreply@shop.example',
      'colleague@example.com',
      'boss@example.com',
    ]);
  });

  it('should not reply to the other recipients when replyAll is off', async () => {
    const email = { ...original, cc: [{ address: 'boss@example.com' }] };
    expect(await repliedTo(email, false)).toEqual(['noreply@shop.example']);
  });

  it('should stop before SMTP when one Reply-To mailbox expands into two recipients', async () => {
    const { service, recipients } = await serviceFor({
      ...original,
      replyTo: [{ address: 'support@shop.example, extra@shop.example' }],
    });
    const error = await service.replyToEmail('test', { emailId: '9', body: 'Thanks' }).then(
      () => null,
      (err: Error) => err.message,
    );
    expect({ error, recipients }).toEqual({
      error: 'Invalid To recipient at position 1.',
      recipients: [],
    });
  });

  it('should keep a quoted comma in a single reply address', async () => {
    const email = { ...original, replyTo: [{ address: '"help,desk"@shop.example' }] };
    expect(await repliedTo(email, false)).toEqual(['"help,desk"@shop.example']);
  });
});

describe('draft recipients', () => {
  it.each([
    ['To', 'to', 'customer@example.com (Sales'],
    ['Cc', 'cc', 'unknown'],
    ['Bcc', 'bcc', 'hidden@example.com Sales'],
  ])(
    'should keep the draft and send nothing for an invalid %s entry',
    async (field, key, address) => {
      const { service, recipients, deleted } = await serviceFor({
        ...original,
        [key]: [{ address: 'valid@example.com' }, { address }],
      });
      const error = await service.sendDraft('test', 9).then(
        () => null,
        (err: Error) => err.message,
      );
      expect({ error, recipients, deleted }).toEqual({
        error: `Invalid ${field} recipient at position 2.`,
        recipients: [],
        deleted: [],
      });
    },
  );

  it('should deliver a Bcc-only draft to its hidden recipient', async () => {
    const { service, recipients, deleted } = await serviceFor({
      ...original,
      to: [],
      bcc: [{ address: 'hidden@example.com' }],
    });
    await service.sendDraft('test', 9);
    expect({ recipients, deleted }).toEqual({ recipients: ['hidden@example.com'], deleted: [9] });
  });

  it('should send a draft to its Bcc recipients', async () => {
    const { service, recipients } = await serviceFor({
      ...original,
      to: [{ address: 'a@example.com' }],
      bcc: [{ address: 'hidden@example.com' }, { address: 'archive@example.com' }],
    });
    await service.sendDraft('test', 9);
    expect(recipients).toEqual(['a@example.com', 'hidden@example.com', 'archive@example.com']);
  });
});

it('should send to all 1,000 To, Cc and Bcc recipients exactly once in order', async () => {
  const { service, recipients } = await serviceFor(original);
  const to = Array.from({ length: 500 }, (_, i) => `reader+${i}@example.test`);
  const cc = Array.from({ length: 250 }, (_, i) => `O'Neil.${i}@team.example.test`);
  const bcc = Array.from({ length: 250 }, (_, i) => `archive-${i}@example.test`);
  const expected = [...to, ...cc, ...bcc];

  const { status, rejected } = await service.sendEmail('test', {
    to,
    cc,
    bcc,
    subject: 'Newsletter',
    body: 'Monthly update',
  });

  expect({ status, rejected, recipients }).toStrictEqual({
    status: 'sent',
    rejected: undefined,
    recipients: expected,
  });
});

describe('a send the server takes for only some recipients', () => {
  const mail = {
    to: ['ok@example.com', 'gone@example.com'],
    bcc: ['hidden@example.com'],
    subject: 'Hello',
    body: 'World',
  };

  it('should name the refused recipients in the result', async () => {
    const { service } = await serviceFor(original, ['gone@example.com']);
    const result = await service.sendEmail('test', mail);
    expect({ status: result.status, rejected: result.rejected }).toEqual({
      status: 'sent',
      rejected: ['gone@example.com'],
    });
  });

  it('should have no refused recipients when the server takes all of them', async () => {
    const { service } = await serviceFor(original);
    expect(await service.sendEmail('test', mail)).not.toHaveProperty('rejected');
  });

  it('should fail when the server refuses every recipient', async () => {
    const { service } = await serviceFor(original, [...mail.to, ...mail.bcc]);
    await expect(service.sendEmail('test', mail)).rejects.toThrow(/550/);
  });
});
