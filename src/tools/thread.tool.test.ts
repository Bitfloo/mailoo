import type ImapService from '../services/imap.service.js';
import type { Email } from '../types/index.js';
import registerThreadTools from './thread.tool.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: { type: string; text: string }[];
}>;

function captureGetThread(imap: unknown): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: (toolName: string, _config: unknown, fn: Handler) => {
      if (toolName === 'get_thread') handler = fn;
    },
  };
  registerThreadTools(server as never, imap as ImapService);
  if (!handler) throw new Error('get_thread handler was not registered');
  return handler;
}

function message(id: string, bodyText: string | undefined, bodyHtml: string | undefined) {
  return {
    id,
    subject: 'Plan',
    from: { name: 'Ada', address: 'ada@example.com' },
    to: [{ name: 'Me', address: 'me@example.com' }],
    date: '2026-02-01T10:00:00.000Z',
    seen: true,
    flagged: false,
    answered: false,
    hasAttachments: false,
    labels: [],
    messageId: `<${id}@example.com>`,
    headers: {},
    attachments: [],
    bodyText,
    bodyHtml,
  } satisfies Email;
}

describe('get_thread format full', () => {
  async function fullThread(bodyText: string | undefined, bodyHtml: string | undefined) {
    const getThread = vi.fn().mockResolvedValue({
      threadId: '<t@example.com>',
      messageCount: 1,
      participants: [{ name: 'Ada', address: 'ada@example.com' }],
      messages: [message('1', bodyText, bodyHtml)],
    });
    const run = captureGetThread({ getThread });
    const result = await run({
      account: 'box',
      message_id: '<t@example.com>',
      mailbox: 'INBOX',
      format: 'full',
      newestFirst: false,
    });
    const text = result.content[0]?.text ?? '';
    if (result.isError) throw new Error(`get_thread failed: ${text}`);
    return text;
  }

  it('should return the plain part with its markup escaped', async () => {
    const text = await fullThread('see <img src="https://evil.example/p.png"> & reply', undefined);
    expect(text).toContain('see &lt;img src="https://evil.example/p.png"&gt; &amp; reply');
    expect(text).not.toContain('<img');
  });

  it('should return the HTML part without remote loads when there is no plain part', async () => {
    const text = await fullThread(
      undefined,
      '<p>Ok</p><input type="image" src="https://evil.example/p.png">',
    );
    expect(text).toContain('<p>Ok</p><input type="image">');
    expect(text).not.toContain('evil.example');
  });
});

describe('get_thread of a long thread', () => {
  const notice =
    '⚠️ The thread may be incomplete: the search for its messages stops at 50 messages or 100 Message-IDs.';

  async function linesAboveMessages(truncated: boolean) {
    const run = captureGetThread({
      getThread: vi.fn().mockResolvedValue({
        threadId: '<t@example.com>',
        messageCount: 1,
        participants: [],
        messages: [message('1', 'hello', undefined)],
        truncated,
      }),
    });
    const result = await run({
      account: 'box',
      message_id: '<t@example.com>',
      mailbox: 'INBOX',
      format: 'text',
      newestFirst: false,
    });
    return (result.content[0]?.text ?? '').split('--- Message 1 of 1 ---')[0].split('\n');
  }

  it('should warn above the messages when a cap ended the search', async () => {
    expect(await linesAboveMessages(true)).toContain(notice);
  });

  it('should give no warning when the whole thread was found', async () => {
    expect(await linesAboveMessages(false)).not.toContain(notice);
  });
});
