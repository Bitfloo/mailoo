import type { ImapFlow } from 'imapflow';

import {
  gmailStrategy,
  keywordStrategy,
  mockClient,
  protonStrategy,
  recordSelectedMailbox,
} from '../test-support/label-client-fake.js';
import { detectLabelStrategy } from './label-strategy.js';

// A UID names a message only within the selected mailbox, and imapflow
// selects it when the lock is taken: another mailbox would label another message.
describe('label mailbox selection', () => {
  it.each([
    ['keyword', 'addLabel', keywordStrategy],
    ['keyword', 'removeLabel', keywordStrategy],
    ['Gmail', 'addLabel', gmailStrategy],
    ['Gmail', 'removeLabel', gmailStrategy],
  ] as const)(
    'should run a %s %s while the message mailbox is selected',
    async (_, method, setup) => {
      const { client, strategy } = await setup();
      const { ranIn, record } = recordSelectedMailbox(client);
      client.messageFlagsAdd.mockImplementation(record(true));
      client.messageFlagsRemove.mockImplementation(record(true));

      await strategy[method](client as unknown as ImapFlow, '5', 'Archive', 'Work');

      expect(ranIn).toEqual(['Archive']);
    },
  );

  it.each([
    ['keyword', 'addLabel', keywordStrategy],
    ['keyword', 'removeLabel', keywordStrategy],
    ['Gmail', 'addLabel', gmailStrategy],
    ['Gmail', 'removeLabel', gmailStrategy],
    ['ProtonMail', 'addLabel', protonStrategy],
  ] as const)('should refuse %s %s when the source UID is missing', async (_, method, setup) => {
    const { client, strategy } = await setup();
    client.getMailboxLock.mockClear();
    client.releaseFn.mockClear();
    await expect(
      strategy[method](client as unknown as ImapFlow, '42', 'Archive', 'Work'),
    ).rejects.toThrow('Email 42 not found in Archive');
    expect(client.getMailboxLock.mock.calls.map(([path]) => path)).toEqual(['Archive']);
    expect(client.getMailboxLock).toHaveBeenCalledBefore(client.fetchAll);
    expect(client.fetchAll).toHaveBeenCalledBefore(client.releaseFn);
    expect([
      ...client.messageFlagsAdd.mock.calls,
      ...client.messageFlagsRemove.mock.calls,
      ...client.messageCopy.mock.calls,
    ]).toEqual([]);
  });

  it.each([keywordStrategy, gmailStrategy, protonStrategy])(
    'should refuse to label a reused UID after the mailbox changed with %s',
    async (setup) => {
      const { client, strategy } = await setup();
      Object.assign(client.mailbox, { uidValidity: 12n });
      await expect(
        strategy.addLabel(client as unknown as ImapFlow, '5', 'Archive', 'Work', '11'),
      ).rejects.toThrow(/UIDVALIDITY/);
      expect(client.fetchAll.mock.calls).toEqual([]);
      expect([client.messageFlagsAdd.mock.calls, client.messageCopy.mock.calls]).toEqual([[], []]);
    },
  );

  it('should refuse folder-wide expunge when removing a ProtonMail label copy', async () => {
    const { client, strategy } = await protonStrategy();
    client.capabilities.clear();
    client.fetchOne.mockResolvedValue({
      uid: 5,
      envelope: { messageId: '<message@example.test>' },
    });
    client.search.mockResolvedValue([12]);
    await expect(
      strategy.removeLabel(client as unknown as ImapFlow, '5', 'Archive', 'Work'),
    ).rejects.toThrow(/UIDPLUS/);
    expect(client.messageDelete.mock.calls).toEqual([]);
  });

  it('should copy a ProtonMail label from the message mailbox', async () => {
    const { client, strategy } = await protonStrategy();
    const { ranIn, record } = recordSelectedMailbox(client);
    client.messageCopy.mockImplementation(record({ path: 'Archive', destination: 'Labels/Work' }));

    await strategy.addLabel(client as unknown as ImapFlow, '5', 'Archive', 'Work');

    expect(ranIn).toEqual(['Archive']);
  });

  it('should read the Message-ID for a ProtonMail label removal in the message mailbox', async () => {
    const { client, strategy } = await protonStrategy();
    const { ranIn, record } = recordSelectedMailbox(client);
    client.fetchOne.mockImplementation(
      record({ uid: 5, envelope: { messageId: '<label-removal@example.test>' } }),
    );
    client.search.mockResolvedValue([12]);

    await strategy.removeLabel(client as unknown as ImapFlow, '5', 'Archive', 'Work');

    expect(ranIn).toEqual(['Archive']);
  });

  it('should delete a ProtonMail label copy in the label folder', async () => {
    const { client, strategy } = await protonStrategy();
    const { ranIn, record } = recordSelectedMailbox(client);
    client.fetchOne.mockResolvedValue({
      uid: 5,
      envelope: { messageId: '<label-removal@example.test>' },
    });
    client.search.mockImplementation(record([12]));
    client.messageDelete.mockImplementation(record(true));

    await strategy.removeLabel(client as unknown as ImapFlow, '5', 'Archive', 'Work');

    expect(ranIn).toEqual(['Labels/Work', 'Labels/Work']);
  });

  // client.mailbox describes whichever mailbox is selected; keywords are sampled from INBOX.
  it.each([
    [
      'keyword detection',
      async () => {
        const client = mockClient(false);
        return { client, call: async () => detectLabelStrategy(client as unknown as ImapFlow) };
      },
    ],
    [
      'keyword listLabels',
      async () => {
        const { client, strategy } = await keywordStrategy();
        return { client, call: async () => strategy.listLabels(client as unknown as ImapFlow) };
      },
    ],
  ])('should read PERMANENTFLAGS for %s while INBOX is selected', async (_, prepare) => {
    const { client, call } = await prepare();
    const { ranIn, selected } = recordSelectedMailbox(client);
    Object.defineProperty(client, 'mailbox', {
      get() {
        ranIn.push(selected());
        return { permanentFlags: new Set(['\\*']) };
      },
    });

    await call();

    expect(ranIn).toEqual(['INBOX']);
  });
});
