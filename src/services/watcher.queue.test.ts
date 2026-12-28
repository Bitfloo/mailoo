import {
  advance,
  deliver,
  expunge,
  fake,
  resetFakeServer,
  seedFolder,
  settle,
} from '../test-support/fake-imapflow.js';
import { hooksConfig, mockImap } from '../test-support/hooks-harness.js';
import { inboxOnly, tearDownWatchers, testAccount } from '../test-support/watcher-harness.js';
import { EmailEventBus } from './event-bus.js';
import HooksService from './hooks.service.js';
import type ImapService from './imap.service.js';
import type { ArrivalEmail, MailArrival } from './mail-arrival/index.js';
import WatcherService, { AUTO_IDLE_DELAY_MS } from './watcher.service.js';

vi.mock('../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('imapflow', async () => ({
  ImapFlow: (await import('../test-support/fake-imapflow.js')).FakeImapFlow,
}));

function deliverBurst(length: number): number[] {
  return deliver('INBOX', ...Array.from({ length }, (_, i) => String(i)));
}

const capacity = HooksService.MAX_PENDING_EMAILS;
let events: EmailEventBus;
let hooks: HooksService;
let watcher: WatcherService;
let handled: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  // Reconnect jitter at zero, so every delay below is the full backoff.
  vi.spyOn(Math, 'random').mockReturnValue(0);
  resetFakeServer();
  seedFolder('INBOX', [38, 40, 41]);

  events = new EmailEventBus();
  handled = [];
  const mailArrival = {
    async handle(email: ArrivalEmail) {
      handled.push(`${email.uidValidity}/${email.meta.id}`);
    },
  } as unknown as MailArrival;
  hooks = new HooksService(hooksConfig({ batchDelay: 3 }), mockImap() as unknown as ImapService, {
    events,
    mailArrival,
  });
  hooks.start({} as never, {});
  watcher = new WatcherService(inboxOnly, [testAccount], events);
  await watcher.start();
  await advance(AUTO_IDLE_DELAY_MS);
});

afterEach(async () => {
  hooks.stop();
  await watcher.stop();
  await tearDownWatchers();
});

describe('WatcherService with the hook queue', () => {
  it('should hold the cursor at the last queued UID and resume without another EXISTS', async () => {
    const ids = deliverBurst(2 * capacity + 3);
    await settle();
    const cursors = [watcher.getStatus()[0].lastSeenUid];
    await advance(3_000);
    cursors.push(watcher.getStatus()[0].lastSeenUid);
    await advance(3_000);
    cursors.push(watcher.getStatus()[0].lastSeenUid);
    await advance(3_000);
    expect(cursors).toEqual([ids[capacity - 1], ids[2 * capacity - 1], ids.at(-1)]);
    expect(handled).toEqual(ids.map((id) => `7/${id}`));
  });

  it('should retain only the last accepted UID across an outage with a partially full queue', async () => {
    const first = deliver('INBOX', 'First');
    await settle();
    await advance(AUTO_IDLE_DELAY_MS);
    const rest = deliverBurst(capacity + 1);
    await settle();
    fake.clients[0].close();
    await advance(5_000);
    expect(handled).toEqual([...first, ...rest].map((id) => `7/${id}`));
  });
});

describe('WatcherService pending deliveries', () => {
  it('should cancel pending work and remove the drain listener on stop', async () => {
    deliverBurst(capacity + 1);
    await settle();
    await watcher.stop();
    await advance(6_000);
    expect({ handled, listeners: events.listenerCount('hooks:drain') }).toEqual({
      handled: [],
      listeners: 0,
    });
  });

  it('should pick up fresh UIDs behind a deferred burst even if a pending message was expunged', async () => {
    const ids = deliverBurst(capacity + 2);
    await settle();
    expunge('INBOX', [ids[capacity]]);
    await advance(AUTO_IDLE_DELAY_MS);
    const [fresh] = deliver('INBOX', 'Fresh');
    await advance(5_000);
    expect(handled).toEqual(
      [...ids.slice(0, capacity), ids[capacity + 1], fresh].map((id) => `7/${id}`),
    );
  });

  it('should discard queued and deferred UIDs from the old UIDVALIDITY after reconnect', async () => {
    deliverBurst(capacity + 1);
    await settle();
    fake.clients[0].close();
    seedFolder('INBOX', [41], 8n);
    await advance(1_000);
    await advance(AUTO_IDLE_DELAY_MS);
    deliver('INBOX', 'Reused UID');
    await advance(6_000);
    expect(handled).toEqual(['8/42']);
  });
});
