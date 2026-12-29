import {
  captureNamedHandler,
  fetchedEmail,
  reportEmail,
  unreadEmail,
} from '../test-support/emails-tool-harness.js';
import { PARTIAL_LIST_NOTICE } from './schema-helpers.js';

describe('get_email markRead', () => {
  it('should leave the message unseen when read_only is true and markRead is true', async () => {
    const setFlags = vi.fn();
    const getEmail = vi.fn().mockResolvedValue(unreadEmail());
    const run = captureNamedHandler('get_email', { getEmail, setFlags }, true);
    const result = await run({ account: 'box', emailId: '1', mailbox: 'INBOX', markRead: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('Status note');
    expect(result.content[0]?.text).toContain('Unread');
    expect(setFlags).not.toHaveBeenCalled();
  });

  it('should mark the message seen when markRead is true and read_only is false', async () => {
    const setFlags = vi.fn().mockResolvedValue(undefined);
    const getEmail = vi.fn().mockResolvedValue(unreadEmail());
    const run = captureNamedHandler('get_email', { getEmail, setFlags }, false);
    const result = await run({ account: 'box', emailId: '1', mailbox: 'INBOX', markRead: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('Status note');
    expect(setFlags).toHaveBeenCalledWith('box', '1', 'INBOX', 'read');
  });
});

function truncatedEmptyPage() {
  return {
    items: [],
    total: 40,
    page: 3,
    pageSize: 20,
    hasMore: false,
    truncated: true,
  };
}

function emptyPage() {
  return {
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
    hasMore: false,
  };
}

describe('untrusted mail text', () => {
  function reportPage(truncated: boolean) {
    return {
      items: [reportEmail()],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false,
      truncated,
    };
  }

  it('should say a list_emails page is partial when the answer was cut short', async () => {
    const listEmails = vi.fn().mockResolvedValue(reportPage(true));
    const run = captureNamedHandler('list_emails', { listEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX' });

    expect(result.content[0]?.text).toContain(PARTIAL_LIST_NOTICE);
  });

  it('should say a search_emails page is partial when the answer was cut short', async () => {
    const searchEmails = vi.fn().mockResolvedValue(reportPage(true));
    const run = captureNamedHandler('search_emails', { searchEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX', query: 'report' });

    expect(result.content[0]?.text).toContain(PARTIAL_LIST_NOTICE);
  });

  it('should print nothing extra on an empty list_emails page when the answer was complete', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ...emptyPage(), truncated: false });
    const run = captureNamedHandler('list_emails', { listEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX' });

    expect(result.content[0]?.text).toBe('No emails found matching the criteria.');
  });

  it('should warn that an empty list_emails page is partial when the answer was cut short', async () => {
    const listEmails = vi.fn().mockResolvedValue(truncatedEmptyPage());
    const run = captureNamedHandler('list_emails', { listEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX' });

    expect(result.content[0]?.text).toContain(PARTIAL_LIST_NOTICE);
  });

  it('should warn that an empty search_emails page is partial when the answer was cut short', async () => {
    const searchEmails = vi.fn().mockResolvedValue(truncatedEmptyPage());
    const run = captureNamedHandler('search_emails', { searchEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX', query: 'report' });

    expect(result.content[0]?.text).toContain(PARTIAL_LIST_NOTICE);
  });

  it('should not warn about a partial list_emails page when the answer was complete', async () => {
    const listEmails = vi.fn().mockResolvedValue(reportPage(false));
    const run = captureNamedHandler('list_emails', { listEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX' });

    expect(result.content[0]?.text).not.toContain(PARTIAL_LIST_NOTICE);
  });

  it('should not warn about a partial search_emails page when the answer was complete', async () => {
    const searchEmails = vi.fn().mockResolvedValue(reportPage(false));
    const run = captureNamedHandler('search_emails', { searchEmails }, false);

    const result = await run({ account: 'box', mailbox: 'INBOX', query: 'report' });

    expect(result.content[0]?.text).not.toContain(PARTIAL_LIST_NOTICE);
  });
});

describe('get_emails partial failure', () => {
  it('should return the fetched subject and the failed id without isError', async () => {
    const getEmail = vi.fn(async (_account: string, emailId: string) => {
      if (emailId === '9') throw new Error('not in mailbox');
      return fetchedEmail('Standup');
    });
    const run = captureNamedHandler('get_emails', { getEmail }, false);
    const result = await run({
      account: 'personal',
      ids: ['1', '9'],
      mailbox: 'INBOX',
      format: 'text',
    });
    const text = result.content[0]?.text ?? '';
    expect(result.isError).toBeUndefined();
    expect(text).toContain('━━━ [1] Standup');
    expect(text).toContain('--- Errors ---');
    expect(text).toContain('[9] Error: not in mailbox');
  });

  it('should return isError when every requested message fails', async () => {
    const getEmail = vi.fn(async () => Promise.reject(new Error('not in mailbox')));
    const run = captureNamedHandler('get_emails', { getEmail }, false);
    const result = await run({
      account: 'personal',
      ids: ['8', '9'],
      mailbox: 'INBOX',
      format: 'text',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('[8] Error: not in mailbox');
    expect(result.content[0]?.text).toContain('[9] Error: not in mailbox');
  });
});

describe('search_emails date aliases', () => {
  it('maps start_date and end_date onto since and before when those are omitted', async () => {
    const searchEmails = vi.fn().mockResolvedValue(emptyPage());
    const run = captureNamedHandler('search_emails', { searchEmails }, false);

    const result = await run({
      account: 'test',
      start_date: '2026-01-01',
      end_date: '2026-02-01',
    });

    expect(result.content[0].text).toBe('No emails found matching the specified filters.');
    expect(searchEmails).toHaveBeenCalledWith(
      'test',
      '',
      expect.objectContaining({
        since: '2026-01-01',
        before: '2026-02-01',
      }),
    );
  });

  it('prefers since and before over start_date and end_date', async () => {
    const searchEmails = vi.fn().mockResolvedValue(emptyPage());
    const run = captureNamedHandler('search_emails', { searchEmails }, false);

    const result = await run({
      account: 'test',
      query: 'invoice',
      since: '2026-03-01',
      before: '2026-04-01',
      start_date: '2026-01-01',
      end_date: '2026-02-01',
    });

    expect(result.content[0].text).toBe('No emails found matching "invoice".');
    expect(searchEmails).toHaveBeenCalledWith(
      'test',
      'invoice',
      expect.objectContaining({
        since: '2026-03-01',
        before: '2026-04-01',
      }),
    );
  });
});
