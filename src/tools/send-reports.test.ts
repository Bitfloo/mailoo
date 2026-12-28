/**
 * What each sending tool tells the caller, and leaves in the audit log, about who the mail reached.
 * The log is the only record of a Bcc and of a refused address once the reply is gone.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import createServer from '../server.js';
import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import type TemplateService from '../services/template.service.js';
import { readAuditEntries } from '../test-support/audit-home.js';
import type { SendResult } from '../types/index.js';
import registerDraftTools from './drafts.tool.js';
import registerSendTools from './send.tool.js';
import { registerTemplateWriteTools } from './templates.tool.js';

const { auditHome } = await vi.hoisted(async () => {
  const { pinAuditHome } = await import('../test-support/audit-home.js');
  return { auditHome: await pinAuditHome() };
});

afterAll(async () => {
  await auditHome.restore();
});

const TO = ['a@example.com'];
const CC = ['copy@example.com'];
const BCC = ['hidden@example.com'];
const REFUSED = ['gone@example.com'];
const PARTIAL_TO = [...TO, ...REFUSED];
const TEMPLATE = { template: 'greeting', variables: { name: 'Ada' } };

/** Calls one tool on a server whose services answer `outcome`: a send result, or a failure. */
async function call(
  name: string,
  args: Record<string, unknown>,
  outcome: Partial<SendResult> | Error,
) {
  const send = async () => {
    if (outcome instanceof Error) throw outcome;
    return { messageId: '<m@example.com>', status: 'sent', savedToSent: true, ...outcome };
  };
  const smtp = {
    sendEmail: send,
    replyToEmail: send,
    forwardEmail: send,
    sendDraft: send,
  } as unknown as SmtpService;
  const imap = {
    saveDraft: async () => {
      if (outcome instanceof Error) throw outcome;
      return { id: 7, mailbox: 'Drafts' };
    },
  } as unknown as ImapService;
  const templates = {
    applyTemplate: async () => {
      if (args.template === 'missing') throw new Error('Template "missing" not found');
      return { subject: 'Hi', body: 'Hello' };
    },
  } as unknown as TemplateService;

  const server = createServer();
  registerSendTools(server, smtp);
  registerDraftTools(server, imap, smtp);
  registerTemplateWriteTools(server, templates, imap, smtp);
  const client = new Client({ name: 'mailoo-send-reports', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const before = (await readAuditEntries(auditHome)).length;
  try {
    const { content } = await client.callTool({ name, arguments: { account: 'work', ...args } });
    const [block] = content as { text: string }[];
    const entries = (await readAuditEntries(auditHome)).slice(before);
    return { text: block?.text ?? '', entries };
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

const mail = { to: TO, subject: 'Hello', body: 'World' };

const SENDS: [string, Record<string, unknown>, Record<string, unknown>][] = [
  [
    'send_email',
    { ...mail, to: PARTIAL_TO, cc: CC, bcc: BCC },
    { to: PARTIAL_TO, cc: CC, bcc: BCC, subject: 'Hello', rejected: REFUSED },
  ],
  [
    'reply_email',
    { emailId: '9', body: 'Thanks' },
    { emailId: '9', mailbox: 'INBOX', to: [...PARTIAL_TO, ...CC], rejected: REFUSED },
  ],
  [
    'forward_email',
    { emailId: '9', to: PARTIAL_TO, cc: CC },
    { to: PARTIAL_TO, cc: CC, emailId: '9', rejected: REFUSED },
  ],
  ['send_draft', { id: 42 }, { id: 42, rejected: REFUSED }],
  [
    'apply_template',
    { ...TEMPLATE, action: 'send', to: PARTIAL_TO, cc: CC, bcc: BCC },
    { template: 'greeting', action: 'send', to: PARTIAL_TO, cc: CC, bcc: BCC, rejected: REFUSED },
  ],
];

describe('a send the server takes for only some recipients', () => {
  const partly = { rejected: REFUSED, recipients: [...PARTIAL_TO, ...CC] };

  it.each(SENDS)('should name the refused recipients in the answer of %s', async (tool, args) => {
    const { text } = await call(tool, args, partly);
    expect(text.split('\n').at(-1)).toBe(
      '⚠️ The server refused: gone@example.com. The other recipients got this email, so send it ' +
        'again only to the refused ones.',
    );
  });

  it.each(SENDS)(
    'should record the recipients and the refused ones in the audit entry of %s',
    async (tool, args, params) => {
      const { entries } = await call(tool, args, partly);
      expect(entries).toEqual([
        { ts: expect.any(String), tool, account: 'work', params, result: 'ok' },
      ]);
    },
  );
});

describe('the answer of reply_email', () => {
  // The recipients come from the original mail, so the caller has not seen them yet.
  it('should list the addresses the reply went to', async () => {
    const recipients = [...TO, ...CC];
    const { text } = await call('reply_email', { emailId: '9', body: 'Thanks' }, { recipients });
    expect(text).toBe(
      '✅ Reply sent successfully!\nTo: a@example.com, copy@example.com\nMessage-ID: <m@example.com>',
    );
  });
});

describe('the audit entry of mail that is not sent', () => {
  it.each([
    ['send_email', { ...mail, cc: CC, bcc: BCC }, { to: TO, cc: CC, bcc: BCC, subject: 'Hello' }],
    ['save_draft', { ...mail, cc: CC, bcc: BCC }, { to: TO, cc: CC, bcc: BCC, subject: 'Hello' }],
    ['forward_email', { emailId: '9', to: TO, cc: CC }, { to: TO, cc: CC, emailId: '9' }],
    [
      'apply_template',
      { ...TEMPLATE, action: 'send', to: TO, bcc: BCC },
      { template: 'greeting', action: 'send', to: TO, bcc: BCC },
    ],
  ])('should hold every recipient when %s fails', async (tool, args, params) => {
    const { entries } = await call(tool, args, new Error('server down'));
    expect(entries).toEqual([
      {
        ts: expect.any(String),
        tool,
        account: 'work',
        params,
        result: 'error',
        error: 'server down',
      },
    ]);
  });

  it.each([
    ['save_draft', { ...mail, cc: CC, bcc: BCC }, { to: TO, cc: CC, bcc: BCC, subject: 'Hello' }],
    [
      'apply_template',
      { ...TEMPLATE, action: 'draft', to: TO, cc: CC, bcc: BCC },
      { template: 'greeting', action: 'draft', to: TO, cc: CC, bcc: BCC },
    ],
  ])('should hold every recipient of a draft saved by %s', async (tool, args, params) => {
    const { entries } = await call(tool, args, {});
    expect(entries.map((entry) => entry.params)).toEqual([params]);
  });

  it('should not exist for a template preview that fails, which touches no mail', async () => {
    const { entries } = await call(
      'apply_template',
      { ...TEMPLATE, template: 'missing', action: 'preview' },
      {},
    );
    expect(entries).toEqual([]);
  });
});
