import type ImapService from '../services/imap.service.js';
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
    attachments: [],
    bodyText,
    bodyHtml,
  };
}

describe('get_thread format full', () => {
  it('should return every message body HTML-safe, from the plain part or the HTML part', async () => {
    const getThread = vi.fn().mockResolvedValue({
      threadId: '<t@example.com>',
      messageCount: 2,
      participants: [{ name: 'Ada', address: 'ada@example.com' }],
      messages: [
        message('1', 'see <img src="https://evil.example/p.png"> & reply', undefined),
        message('2', undefined, '<p>Ok</p><input type="image" src="https://evil.example/p.png">'),
      ],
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
    expect(result.isError).toBeUndefined();
    expect(text).toContain('see &lt;img src="https://evil.example/p.png"&gt; &amp; reply');
    expect(text).toContain('<p>Ok</p><input type="image">');
    // The only remaining mention of the remote URL is the escaped text of the plain part.
    expect(text).not.toMatch(/<[a-z]+[^>]*evil\.example/i);
  });
});
