import type ImapService from '../services/imap.service.js';
import registerEmailsTools from '../tools/emails.tool.js';
import type { Email, EmailMeta } from '../types/index.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: { type: string; text: string }[];
}>;

export function captureNamedHandler(name: string, imap: unknown, readOnly: boolean): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: (toolName: string, _config: unknown, fn: Handler) => {
      if (toolName === name) handler = fn;
    },
  };
  registerEmailsTools(server as never, imap as ImapService, readOnly);
  if (!handler) throw new Error(`${name} handler was not registered`);
  return handler;
}

export function unreadEmail(): Email {
  return {
    id: '1',
    subject: 'Status note',
    from: { name: 'Eve', address: 'eve@example.com' },
    to: [{ name: 'Me', address: 'me@example.com' }],
    date: '2026-01-01T00:00:00.000Z',
    messageId: '<m@example.com>',
    seen: false,
    flagged: false,
    answered: false,
    labels: [],
    hasAttachments: false,
    attachments: [],
    headers: {},
    bodyText: 'hello',
  };
}

export function fetchedEmail(subject: string): Email {
  return {
    ...unreadEmail(),
    subject,
    from: { name: 'Ada', address: 'ada@example.com' },
    date: '2026-02-01T10:00:00.000Z',
    bodyText: 'See you then',
    seen: true,
  };
}

export function reportEmail(): EmailMeta {
  return {
    id: '4',
    subject: 'Quarterly report',
    from: { address: 'ada@example.com' },
    to: [{ address: 'me@example.com' }],
    date: '2026-01-02T00:00:00.000Z',
    seen: true,
    flagged: false,
    answered: false,
    labels: [],
    hasAttachments: false,
  };
}
