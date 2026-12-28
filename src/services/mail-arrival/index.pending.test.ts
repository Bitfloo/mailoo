import fs from 'node:fs/promises';
import path from 'node:path';

import { xdg } from '../../config/xdg.js';
import { mcpLog } from '../../logging.js';
import audit from '../../safety/audit.js';
import {
  arrivalEmail,
  createArrival,
  mockImap,
  sdkAnswers,
  systemOneMock,
  twoAccountArrival,
} from '../../test-support/mail-arrival-harness.js';
import { ImapWriteRefused } from '../imap-writes.js';

vi.mock(
  '@typesafe-ai/sdk',
  async () => (await import('../../test-support/mail-arrival-harness.js')).typesafeSdkStub,
);
vi.mock('../../logging.js', () => ({ mcpLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../safety/audit.js', () => ({
  default: { log: vi.fn().mockResolvedValue(undefined) },
}));

const pending = () => path.join(xdg.state, 'pending-filings');
const held = { kind: 'incomplete', steps: { flag: 'held', move: 'held' } };

beforeEach(() => {
  vi.clearAllMocks();
  systemOneMock.mockResolvedValue(sdkAnswers());
});

it('should persist the intended actions before the first IMAP write and clear them on success', async () => {
  const imap = mockImap();
  const snapshots: unknown[] = [];
  imap.setFlags.mockImplementation(async () => {
    const [name] = await fs.readdir(pending());
    const file = path.join(pending(), name);
    snapshots.push(JSON.parse(await fs.readFile(file, 'utf8')));
    if (process.platform !== 'win32') {
      snapshots.push((await fs.stat(pending())).mode % 512, (await fs.stat(file)).mode % 512);
    }
  });
  const result = await (await createArrival(imap)).handle(arrivalEmail('10'));
  expect({ snapshots, files: await fs.readdir(pending()), result: result.kind }).toEqual({
    snapshots: [
      {
        account: 'personal',
        mailbox: 'INBOX',
        uidValidity: '71',
        uid: '10',
        flag: true,
        destination: 'Receipts',
      },
      ...(process.platform !== 'win32' ? [0o700, 0o600] : []),
    ],
    files: [],
    result: 'apply',
  });
});

it('should block a second worker while the first is still filing the same message', async () => {
  const imap = mockImap();
  const first = await createArrival(imap);
  const second = await createArrival(imap);
  const notice = arrivalEmail('10');
  let concurrent: unknown;
  imap.setFlags.mockImplementationOnce(async () => {
    concurrent = await second.handle(notice);
  });
  const result = await first.handle(notice);
  expect({
    concurrent,
    result: result.kind,
    flags: imap.setFlags.mock.calls.length,
    moves: imap.moveEmail.mock.calls.length,
    pending: await fs.readdir(pending()),
  }).toEqual({ concurrent: held, result: 'apply', flags: 1, moves: 1, pending: [] });
});

it.each(['unknown', 'partial'])(
  'should hold a repeated filing after restart on %s outcome',
  async (outcome) => {
    const imap = mockImap();
    imap.moveEmail.mockRejectedValueOnce(
      outcome === 'partial' ? new ImapWriteRefused('refused') : new Error('lost reply'),
    );
    const notice = arrivalEmail('10');
    await (await createArrival(imap)).handle(notice);
    vi.mocked(mcpLog).mockClear();
    const fresh = await createArrival(imap, { autoFlag: false });
    const warnings = vi.mocked(mcpLog).mock.calls.map(([, , message]) => message);
    const result = await fresh.handle(notice);
    expect({
      warnings,
      result,
      flags: imap.setFlags.mock.calls.length,
      moves: imap.moveEmail.mock.calls.length,
      audit: vi.mocked(audit.log).mock.calls.at(-1)?.[3],
      pending: (await fs.readdir(pending())).length,
    }).toEqual({
      warnings: [expect.stringContaining('pending-filings')],
      result: { kind: 'incomplete', steps: { flag: 'skipped', move: 'held' } },
      flags: 1,
      moves: 1,
      audit: 'error',
      pending: 1,
    });
  },
);

it('should clear the record after definitive refusal of every requested write', async () => {
  const imap = mockImap();
  imap.moveEmail.mockRejectedValueOnce(new ImapWriteRefused('stale mailbox'));
  const arrival = await createArrival(imap, { autoFlag: false });
  const result = await arrival.handle(arrivalEmail('10'));
  expect({ result, files: await fs.readdir(pending()) }).toEqual({
    result: { kind: 'incomplete', steps: { flag: 'skipped', move: 'refused' } },
    files: [],
  });
});

it.each([
  ['account', arrivalEmail('10', 'work')],
  ['folder', { ...arrivalEmail('10'), mailbox: 'Support' }],
  ['generation', { ...arrivalEmail('10'), uidValidity: '72' }],
  ['UID', arrivalEmail('11')],
] as const)('should keep a pending record while allowing a different %s', async (_, other) => {
  const imap = mockImap();
  imap.moveEmail.mockRejectedValueOnce(new Error('disconnected'));
  await (await twoAccountArrival(imap)).handle(arrivalEmail('10'));
  const records = await fs.readdir(pending());
  const result = await (await twoAccountArrival(imap)).handle(other);
  expect([result.kind, await fs.readdir(pending())]).toEqual(['apply', records]);
});

it('should hold the original UID even when only a flag is now requested', async () => {
  const imap = mockImap();
  imap.moveEmail.mockRejectedValueOnce(new Error('disconnected'));
  const notice = arrivalEmail('10');
  await (await createArrival(imap)).handle(notice);
  const flagsOnly = await createArrival(imap, { autoMove: false });
  expect({
    result: await flagsOnly.handle(notice),
    flags: imap.setFlags.mock.calls.length,
  }).toEqual({
    result: { kind: 'incomplete', steps: { flag: 'held', move: 'skipped' } },
    flags: 1,
  });
});

it('should hold the same UID after restart if the INBOX spelling changes', async () => {
  const imap = mockImap();
  imap.moveEmail.mockRejectedValueOnce(new Error('disconnected'));
  const notice = arrivalEmail('10');
  await (await createArrival(imap)).handle(notice);
  const fresh = await createArrival(imap, { sourceFolders: ['Inbox'] });
  expect(await fresh.handle({ ...notice, mailbox: 'Inbox' })).toEqual(held);
});

it('should block both writes when the private state directory is unusable', async () => {
  await fs.mkdir(xdg.state, { recursive: true });
  await fs.writeFile(pending(), 'occupied');
  const imap = mockImap();
  const result = await (await createArrival(imap)).handle(arrivalEmail('10'));
  expect([
    result,
    imap.moveEmail.mock.calls,
    imap.setFlags.mock.calls,
    await fs.readFile(pending(), 'utf8'),
  ]).toEqual([held, [], [], 'occupied']);
});

it.each([
  ['10', undefined],
  ['10', '0'],
  ['10', '4294967296'],
  ['0', '71'],
  ['4294967296', '71'],
  ['1e2', '71'],
] as const)(
  'should refuse automatic writes for invalid UID %s or UIDVALIDITY %s',
  async (uid, uidValidity) => {
    const imap = mockImap();
    const result = await (await createArrival(imap)).handle({ ...arrivalEmail(uid), uidValidity });
    expect([result, imap.moveEmail.mock.calls, imap.setFlags.mock.calls]).toEqual([held, [], []]);
  },
);

it('should not create any filing state when automatic writes are off', async () => {
  const arrival = await createArrival(mockImap(), { autoMove: false, autoFlag: false });
  await arrival.handle(arrivalEmail('10'));
  await expect(fs.stat(pending())).rejects.toMatchObject({ code: 'ENOENT' });
});
