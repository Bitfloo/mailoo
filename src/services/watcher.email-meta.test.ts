import { parser } from 'imapflow/lib/handler/imap-handler';
import { parseEnvelope } from 'imapflow/lib/tools';
import { nestedInMultipart } from '../test-support/imap-bodystructure.js';
import type { WatcherFetchMessage } from './watcher-fetch.js';
import { buildEmailMeta } from './watcher-fetch.js';

// The shape imapflow's fetch yields for `{ envelope, flags, bodyStructure }`.
const fetched: WatcherFetchMessage = {
  uid: 9,
  envelope: {
    subject: 'Hello',
    messageId: '<id@example.com>',
    from: [{ name: 'Ada', address: 'ada@example.com' }],
    to: [{ address: 'bob@example.com' }],
    date: new Date('2026-01-02T00:00:00.000Z'),
  },
};

const textPart = { part: '1', type: 'text/plain', encoding: 'quoted-printable', size: 120 };

describe('buildEmailMeta', () => {
  it('should take the message id from the envelope', () => {
    const meta = buildEmailMeta(fetched);
    expect(meta).toMatchObject({ id: '9', subject: 'Hello', messageId: '<id@example.com>' });
  });

  it('should map every envelope and flag field of a fetched message', () => {
    const meta = buildEmailMeta({
      ...fetched,
      flags: new Set(['\\Seen', '\\Flagged', '\\Answered', '\\Draft', '$Important']),
      envelope: {
        ...fetched.envelope,
        to: [{ name: 'Bob', address: 'bob@example.com' }, { address: 'carol@example.com' }],
      },
    });
    expect(meta).toEqual({
      id: '9',
      subject: 'Hello',
      from: { name: 'Ada', address: 'ada@example.com' },
      to: [{ name: 'Bob', address: 'bob@example.com' }, { address: 'carol@example.com' }],
      date: '2026-01-02T00:00:00.000Z',
      seen: true,
      flagged: true,
      answered: true,
      hasAttachments: false,
      labels: ['$Important'],
      messageId: '<id@example.com>',
    });
  });

  it.each([
    {
      group: 'an empty group',
      to: '(NIL NIL "undisclosed-recipients" NIL)(NIL NIL NIL NIL)',
      expected: [],
    },
    {
      group: 'a group after an individual recipient',
      to: '("Bob" NIL "bob" "example.test")(NIL NIL "Team" NIL)("Ada" NIL "ada" "example.test")(NIL NIL NIL NIL)',
      expected: [
        { name: 'Bob', address: 'bob@example.test' },
        { name: 'Ada', address: 'ada@example.test' },
      ],
    },
  ])('should keep only individual recipients in order for $group', async ({ to, expected }) => {
    const response = await parser(
      Buffer.from(`* 1 FETCH (ENVELOPE (NIL "Hello" NIL NIL NIL (${to}) NIL NIL NIL NIL))`),
    );
    const items = response.attributes?.find(Array.isArray);
    const envelope = Array.isArray(items) ? items[1] : undefined;
    if (!Array.isArray(envelope)) throw new Error('imapflow parsed no ENVELOPE');

    const meta = buildEmailMeta({
      ...fetched,
      envelope: { ...fetched.envelope, to: parseEnvelope(envelope).to },
    });
    expect(meta.to).toEqual(expected);
  });

  it('should date a message whose Date header imapflow could not parse when it was seen', () => {
    // imapflow yields the raw header text instead of a Date when the header does not parse.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
    try {
      const envelope = { ...fetched.envelope, date: 'Thursday, sometime last week' };
      expect(buildEmailMeta({ ...fetched, envelope }).date).toBe('2028-01-15T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('should date a message with no Date header when it was seen', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
    try {
      const { date, ...envelope } = fetched.envelope ?? {};
      expect(buildEmailMeta({ ...fetched, envelope }).date).toBe('2028-01-15T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('should keep the date of a message whose Date header imapflow handed over as text', () => {
    const envelope = { ...fetched.envelope, date: 'Mon, 02 Mar 2026 09:00:00 +0000' };
    expect(buildEmailMeta({ ...fetched, envelope }).date).toBe('2026-03-02T09:00:00.000Z');
  });

  it("should name a message without a subject '(no subject)'", () => {
    const { subject, ...envelope } = fetched.envelope ?? {};
    expect(buildEmailMeta({ ...fetched, envelope }).subject).toBe('(no subject)');
  });

  it('should mark a message seen only when it carries \\Seen', () => {
    const read = buildEmailMeta({ ...fetched, flags: new Set(['\\Seen', '\\Flagged']) });
    const unread = buildEmailMeta({ ...fetched, flags: new Set() });
    expect([read.seen, unread.seen]).toEqual([true, false]);
  });

  it('should list no system flag as a label', () => {
    // Every system flag RFC 3501 defines, next to one user keyword.
    const systemFlags = ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft', '\\Recent'];
    const meta = buildEmailMeta({ ...fetched, flags: new Set([...systemFlags, '$Important']) });
    expect(meta.labels).toEqual(['$Important']);
  });

  it('should detect an attachment nested in a multipart body', () => {
    const withPdf = buildEmailMeta({
      ...fetched,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          textPart,
          {
            part: '2',
            type: 'application/pdf',
            disposition: 'attachment',
            dispositionParameters: { filename: 'invoice.pdf' },
            encoding: 'base64',
            size: 48_213,
          },
        ],
      },
    });
    const textOnly = buildEmailMeta({
      ...fetched,
      bodyStructure: { type: 'multipart/alternative', childNodes: [textPart] },
    });
    expect([withPdf.hasAttachments, textOnly.hasAttachments]).toEqual([true, false]);
  });

  // The depth docs/tools.md publishes, written out so a change to the limit has to change it.
  it.each([
    [32, true],
    [33, false],
    [100_000, false],
  ])('should see an attachment %i containers deep: %s', (depth, expected) => {
    const pdf = { part: '9', type: 'application/pdf', disposition: 'attachment' };
    const meta = buildEmailMeta({ ...fetched, bodyStructure: nestedInMultipart(depth, pdf) });
    expect(meta.hasAttachments).toBe(expected);
  });
});
