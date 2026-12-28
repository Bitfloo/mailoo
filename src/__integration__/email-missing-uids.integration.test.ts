import {
  buildTestAccount,
  createTestServices,
  seedEmail,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

describe('Writes after UID removal', () => {
  const services = createTestServices(buildTestAccount());
  const destination = 'MovedBeforeWrite';

  beforeAll(async () => {
    await services.imapService.createMailbox(TEST_ACCOUNT_NAME, destination);
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // IMAP can acknowledge a UID command even when every matching message has moved away.
  it.each<[string, (id: string) => Promise<void>]>([
    [
      'move',
      async (id) => services.imapService.moveEmail(TEST_ACCOUNT_NAME, id, 'INBOX', destination),
    ],
    ['trash', async (id) => services.imapService.deleteEmail(TEST_ACCOUNT_NAME, id)],
    [
      'expunge',
      async (id) => services.imapService.deleteEmail(TEST_ACCOUNT_NAME, id, 'INBOX', true),
    ],
    ['flag', async (id) => services.imapService.setFlags(TEST_ACCOUNT_NAME, id, 'INBOX', 'flag')],
    ['label', async (id) => services.imapService.addLabel(TEST_ACCOUNT_NAME, id, 'INBOX', 'Work')],
  ])('should refuse to %s a message already moved out of INBOX', async (action, write) => {
    const subject = `Moved before ${action}`;
    await seedEmail({ subject });
    await waitForDelivery(subject);
    const imap = services.imapService;
    const { items } = await imap.listEmails(TEST_ACCOUNT_NAME, { subject });
    const { id } = items[0];
    await imap.moveEmail(TEST_ACCOUNT_NAME, id, 'INBOX', destination);

    await expect(write(id)).rejects.toThrow(`Email ${id} not found in INBOX`);
  });

  it('should mark the present message once and report the vanished UID in a mixed batch', async () => {
    const subject = 'Mixed UID status';
    await seedEmail({ subject });
    await waitForDelivery(subject);
    const imap = services.imapService;
    const { items } = await imap.listEmails(TEST_ACCOUNT_NAME, { subject });
    const id = items[0].id;
    const result = await imap.bulkSetFlags(
      TEST_ACCOUNT_NAME,
      [Number(id), Number(id), 900000],
      'INBOX',
      'flag',
    );
    const actual = await imap.getEmailFlags(TEST_ACCOUNT_NAME, id);
    expect([result, actual.flagged]).toEqual([
      { total: 2, succeeded: 1, failed: 1, errors: [expect.stringContaining('900000')] },
      true,
    ]);
  });
});
