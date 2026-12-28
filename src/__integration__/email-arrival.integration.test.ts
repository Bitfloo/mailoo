import { onTestFinished } from 'vitest';
import { MailArrival } from '../services/mail-arrival/index.js';
import { readAuditEntries } from '../test-support/audit-home.js';
import {
  sdkAnswers,
  systemOneConfig,
  systemOneMock,
} from '../test-support/mail-arrival-harness.js';
import {
  buildTestAccount,
  createTestServices,
  seedEmailWithAttachment,
  waitForDelivery,
} from './helpers/index.js';

vi.mock(
  '@typesafe-ai/sdk',
  async () => (await import('../test-support/mail-arrival-harness.js')).typesafeSdkStub,
);

const auditHome = await vi.hoisted(async () => {
  const { pinAuditHome } = await import('../test-support/audit-home.js');
  return pinAuditHome();
});

afterAll(async () => auditHome.restore());

async function prepareArrival(subject: string) {
  const account = buildTestAccount();
  const { imapService: imap, connections } = createTestServices(account);
  onTestFinished(async () => connections.closeAll());
  const config = systemOneConfig({ includeBody: true });
  const destination = config.folders[0].path;
  systemOneMock.mockClear().mockResolvedValue(sdkAnswers());
  await imap.createMailbox(account.name, destination);
  const arrival = await MailArrival.tryCreate({
    config,
    imap,
    accounts: [account],
    apiKey: 'test-key',
  });
  if (!arrival) throw new Error('Expected System One to be available');
  await seedEmailWithAttachment('receipt.txt', 'private attachment', {
    subject,
    text: 'Invoice enclosed',
  });
  await waitForDelivery(subject);
  const client = await connections.getImapClient(account.name);
  const { uidValidity } = await client.mailboxOpen('INBOX');
  const messages = async (mailbox = 'INBOX') =>
    (await imap.listEmails(account.name, { mailbox, subject })).items;
  const [meta] = await messages();
  const notice = {
    account: account.name,
    mailbox: 'INBOX',
    meta,
    uidValidity: String(uidValidity),
  };
  const entries = async () =>
    (await readAuditEntries(auditHome)).filter((entry) => entry.params.uid === meta.id);
  return { arrival, notice, messages, destination, entries, imap };
}

it('should file an unread message once across stale, current and repeated notices', async () => {
  const { arrival, notice, messages, destination, entries, imap } =
    await prepareArrival('Arrival epoch test');
  onTestFinished(async () => imap.deleteMailbox(notice.account, destination));

  // A UID may be reassigned to an unrelated message after a mailbox rebuild.
  await arrival.handle({ ...notice, uidValidity: String(BigInt(notice.uidValidity) + 1n) });
  expect({ source: await messages(), classifications: systemOneMock.mock.calls }).toMatchObject({
    source: [{ seen: false, flagged: false }],
    classifications: [],
  });

  await arrival.handle(notice);
  await arrival.handle(notice);
  expect({
    destination: await messages(destination),
    source: await messages(),
    audit: await entries(),
    classifications: systemOneMock.mock.calls.map(([request]) => request),
  }).toMatchObject({
    source: [],
    destination: [{ flagged: true, seen: false }],
    audit: [{ result: 'ok', params: { steps: { flag: 'ok', move: 'ok' } } }],
    classifications: [
      {
        state: {
          message: {
            body: 'Invoice enclosed',
            attachments: [{ filename: 'receipt.txt', mime: 'text/plain' }],
          },
        },
      },
    ],
  });
});

it('should audit one partial filing when a destination disappears after LIST', async () => {
  const { arrival, notice, messages, destination, entries, imap } =
    await prepareArrival('Arrival missing folder');
  await imap.deleteMailbox(notice.account, destination);
  await arrival.handle(notice);
  await arrival.handle(notice);
  expect({ source: await messages(), audit: await entries() }).toMatchObject({
    source: [{ id: notice.meta.id, flagged: true, seen: false }],
    audit: [{ result: 'error', params: { steps: { flag: 'ok', move: 'unknown' } } }],
  });
});

it('should hold a partial filing across a new IMAP session even after the folder returns', async () => {
  const { arrival, notice, messages, destination, entries, imap } = await prepareArrival(
    'Arrival held across sessions',
  );
  await imap.deleteMailbox(notice.account, destination);
  await arrival.handle(notice);
  await imap.createMailbox(notice.account, destination);
  onTestFinished(async () => imap.deleteMailbox(notice.account, destination));
  // A user clearing the flag while investigating must not have it reapplied by a second worker.
  await imap.setFlags(notice.account, notice.meta.id, 'INBOX', 'unflag');

  const account = buildTestAccount();
  const fresh = createTestServices(account);
  onTestFinished(async () => fresh.connections.closeAll());
  const restarted = await MailArrival.tryCreate({
    config: systemOneConfig({ includeBody: true }),
    imap: fresh.imapService,
    accounts: [account],
    apiKey: 'test-key',
  });
  const result = await restarted?.handle(notice);
  expect({
    result,
    source: await messages(),
    target: await messages(destination),
    audit: await entries(),
  }).toMatchObject({
    result: { kind: 'incomplete', steps: { flag: 'held', move: 'held' } },
    source: [{ id: notice.meta.id, flagged: false, seen: false }],
    target: [],
    audit: [
      { result: 'error', params: { steps: { flag: 'ok', move: 'unknown' } } },
      { result: 'error', params: { steps: { flag: 'held', move: 'held' } } },
    ],
  });
});
