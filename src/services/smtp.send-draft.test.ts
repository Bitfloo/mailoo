import MailComposer from 'nodemailer/lib/mail-composer';
import type { IConnectionManager } from '../connections/types.js';
import type RateLimiter from '../safety/rate-limiter.js';
import type ImapService from './imap.service.js';
import { MAX_OUTGOING_ATTACHMENT_BYTES } from './outgoing-attachments.js';
import SmtpService from './smtp.service.js';

vi.mock('../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

/** Shape ImapService.fetchDraft returns for a reply draft with a PDF in Gmail's Drafts. */
function replyDraft() {
  return {
    mailbox: '[Gmail]/Drafts',
    uidValidity: '123',
    email: {
      id: '42',
      subject: 'Re: Contract follow-up',
      from: { name: 'Draft Author', address: 'test@example.com' },
      to: [{ name: 'Rita', address: 'recipient@example.com' }, { address: 'legal@example.com' }],
      cc: [{ address: 'manager@example.com' }, { address: 'archive@example.com' }],
      bcc: [{ address: 'hidden@example.com' }],
      date: '2026-10-01T08:00:00.000Z',
      seen: true,
      flagged: false,
      answered: false,
      hasAttachments: true,
      labels: [],
      messageId: '<draft-42@example.com>',
      inReplyTo: '<orig-7@example.com>',
      references: ['<root-1@example.com>', '<orig-7@example.com>'],
      bodyText: 'Signed copy attached.',
      attachments: [{ filename: 'contract.pdf', mimeType: 'application/pdf', size: 9 }],
      headers: {},
    },
    files: [
      {
        filename: 'contract.pdf',
        contentType: 'application/pdf',
        contentDisposition: 'attachment',
        content: Buffer.from('%PDF-1.7\n'),
      },
      {
        filename: false,
        contentType: 'image/png',
        contentDisposition: 'inline',
        cid: 'logo@example.com',
        content: Buffer.from('logo-bytes'),
      },
    ],
  };
}

describe('SmtpService.sendDraft', () => {
  const sendMail = vi.fn();
  let imap: {
    fetchDraft: ReturnType<typeof vi.fn>;
    deleteDraft: ReturnType<typeof vi.fn>;
    appendSentMessage: ReturnType<typeof vi.fn>;
  };
  let allowed: boolean;

  beforeEach(() => {
    allowed = true;
    sendMail.mockReset().mockResolvedValue({ messageId: '<sent-42@example.com>' });
    imap = {
      fetchDraft: vi.fn().mockResolvedValue(replyDraft()),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
      appendSentMessage: vi.fn().mockResolvedValue(undefined),
    };
  });

  /** The configured account for `name`: "test", or a second account for any other name. */
  function account(name?: string) {
    const [user, fullName] = name === 'test' ? ['test', 'Test User'] : ['other', 'Other Desk'];
    return {
      name: user,
      email: `${user}@example.com`,
      fullName,
      username: `${user}@example.com`,
      imap: { host: 'imap.example.com', port: 993, tls: true, starttls: false, verifySsl: true },
      smtp: { host: 'smtp.example.com', port: 465, tls: true, starttls: false, verifySsl: true },
    };
  }

  const otherSendMail = vi.fn();

  function service(saveToSent = true): SmtpService {
    otherSendMail.mockReset().mockResolvedValue({ messageId: '<other@example.com>' });
    const connections = {
      getAccount: vi.fn(account),
      getAccountNames: vi.fn().mockReturnValue(['test', 'other']),
      getImapClient: vi.fn(),
      getSmtpTransport: vi.fn().mockImplementation(async (name: string) => ({
        sendMail: name === 'test' ? sendMail : otherSendMail,
      })),
      closeAll: vi.fn(),
    } satisfies IConnectionManager;
    const rateLimiter = { tryConsume: vi.fn(() => allowed) } as unknown as RateLimiter;
    return new SmtpService(connections, rateLimiter, imap as unknown as ImapService, saveToSent);
  }

  it('should send the draft recipients, subject, threading headers and text body', async () => {
    await service().sendDraft('test', 42);
    const mail = sendMail.mock.calls[0]?.[0];
    const { from, to, cc } = new MailComposer(mail).compile().getAddresses();
    expect({
      from,
      to,
      cc,
      subject: mail.subject,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
      text: mail.text,
      html: mail.html,
    }).toMatchObject({
      from: [{ name: 'Test User', address: 'test@example.com' }],
      to: [{ address: 'recipient@example.com' }, { address: 'legal@example.com' }],
      cc: [{ address: 'manager@example.com' }, { address: 'archive@example.com' }],
      subject: 'Re: Contract follow-up',
      inReplyTo: '<orig-7@example.com>',
      references: '<root-1@example.com> <orig-7@example.com>',
      text: 'Signed copy attached.',
      html: undefined,
    });
  });

  it('should deliver to Bcc without including the address in the Sent copy', async () => {
    await service().sendDraft('test', 42);
    const [, raw] = imap.appendSentMessage.mock.calls[0];
    const copy = raw.toString();
    expect({
      recipient: new MailComposer(sendMail.mock.calls[0][0]).compile().getAddresses().bcc,
      visible: /^Bcc:/im.test(copy) || copy.includes('hidden@example.com'),
    }).toMatchObject({ recipient: [{ address: 'hidden@example.com' }], visible: false });
  });

  it('should send an HTML draft as html without a text part', async () => {
    const draft = replyDraft();
    imap.fetchDraft.mockResolvedValue({
      ...draft,
      email: { ...draft.email, bodyHtml: '<p>Signed copy attached.</p>' },
    });
    await service().sendDraft('test', 42);
    const mail = sendMail.mock.calls[0]?.[0];
    expect({ html: mail.html, text: mail.text }).toEqual({
      html: '<p>Signed copy attached.</p>',
      text: undefined,
    });
  });

  it('should fetch the draft from the mailbox it was given, with the size limit', async () => {
    await service().sendDraft('test', 42, 'Entwürfe');
    expect(imap.fetchDraft.mock.calls).toEqual([
      ['test', 42, 'Entwürfe', MAX_OUTGOING_ATTACHMENT_BYTES],
    ]);
  });

  // The logo keeps its cid, which the HTML names, and the unnamed part gets no invented name.
  it('should attach every file of the draft as it is stored there', async () => {
    await service().sendDraft('test', 42);
    expect(sendMail.mock.calls[0]?.[0].attachments).toEqual(replyDraft().files);
  });

  it('should refuse a draft send over the rate limit before fetching the draft', async () => {
    allowed = false;
    const error = await service()
      .sendDraft('test', 42)
      .then(
        () => 'sent',
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
    expect({ error, fetches: imap.fetchDraft.mock.calls.length }).toEqual({
      error: 'Rate limit exceeded for account "test". Please wait before sending more emails.',
      fetches: 0,
    });
  });

  it('should send from the draft account, through its transport, and file its Sent copy there', async () => {
    await service().sendDraft('test', 42);
    expect({
      from: new MailComposer(sendMail.mock.calls[0][0]).compile().getEnvelope().from,
      otherSends: otherSendMail.mock.calls.length,
      sentCopyAccounts: imap.appendSentMessage.mock.calls.map(([name]) => name),
    }).toEqual({
      from: 'test@example.com',
      otherSends: 0,
      sentCopyAccounts: ['test'],
    });
  });

  it('should refuse local file and URL access in the sent mail', async () => {
    await service().sendDraft('test', 42);
    const mail = sendMail.mock.calls[0]?.[0];
    expect({ file: mail.disableFileAccess, url: mail.disableUrlAccess }).toEqual({
      file: true,
      url: true,
    });
  });

  it('should report an empty message id when the transport returns none', async () => {
    sendMail.mockResolvedValue({});
    const result = await service().sendDraft('test', 42);
    expect(result.messageId).toBe('');
  });

  it('should not append a Sent copy when save_to_sent is off', async () => {
    const result = await service(false).sendDraft('test', 42);
    expect({
      appended: imap.appendSentMessage.mock.calls,
      savedToSent: result.savedToSent,
    }).toEqual({ appended: [], savedToSent: true });
  });

  it("should report the caller's message id when the transport returns none", async () => {
    sendMail.mockResolvedValue({});
    const result = await service().sendEmail('test', {
      to: ['recipient@example.com'],
      subject: 'Contract follow-up',
      body: 'Signed copy attached.',
      messageId: '<stable-7@example.com>',
    });
    expect(result.messageId).toBe('<stable-7@example.com>');
  });
});
