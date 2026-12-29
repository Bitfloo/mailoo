/**
 * `mailoo scheduler check` runs as its own process from cron and never goes through the server
 * start, so the scheduler itself must leave the state root owner-only and must not send from a
 * queue directory somebody else could have put there.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import queueId from '../test-support/queue-id.js';
import {
  createService,
  daysFromNow,
  fillQueue,
  MAX_PENDING_SCHEDULES,
  pendingRecord,
  scheduledDir,
  stateHome,
  writeDue,
} from '../test-support/scheduler-fixtures.js';

const mailooState = path.join(stateHome, 'mailoo');
const sentDir = path.join(scheduledDir, 'sent');
const queues = [
  { name: 'pending', dir: scheduledDir },
  { name: 'sent', dir: sentDir },
];

async function modeOf(target: string): Promise<number> {
  // eslint-disable-next-line no-bitwise
  return (await fs.stat(target)).mode & 0o777;
}

async function reset(): Promise<void> {
  await fs.rm(mailooState, { recursive: true, force: true });
}

// Changing a file owner needs root. Keep the actual file type and permissions.
function ownedBySomeoneElse(file: string): void {
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
    const info = await lstat(target, options as { bigint?: false });
    if (String(target) !== file) return info;
    return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
      uid: (process.getuid?.() ?? 0) + 1,
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2028-01-15T00:00:00.000Z') });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await reset();
});

describe.skipIf(process.platform === 'win32')('scheduler state root', () => {
  it.each([
    ['755', 0o755],
    ['775', 0o775],
  ] as const)(
    'should set a state root left at %s to owner-only when a check runs',
    async (_label, mode) => {
      await fs.mkdir(scheduledDir, { recursive: true });
      await fs.chmod(mailooState, mode);
      const { service } = createService();
      await service.checkAndSend();
      expect(await modeOf(mailooState)).toBe(0o700);
    },
  );

  it('should set a state root left at 0775 to owner-only when an email is scheduled', async () => {
    await fs.mkdir(scheduledDir, { recursive: true });
    await fs.chmod(mailooState, 0o775);
    const { service } = createService();
    await service.schedule('personal', {
      to: ['user@example.com'],
      subject: 'Hello',
      body: 'Body',
      sendAt: daysFromNow(2),
    });
    expect(await modeOf(mailooState)).toBe(0o700);
  });

  it('should leave a parent of the state root as it was', async () => {
    await fs.mkdir(scheduledDir, { recursive: true });
    await fs.chmod(stateHome, 0o755);
    await fs.chmod(mailooState, 0o775);
    const { service } = createService();
    await service.checkAndSend();
    expect(await modeOf(stateHome)).toBe(0o755);
  });

  it('should restrict the root and both queue directories when listing before server startup', async () => {
    const dirs = [mailooState, scheduledDir, sentDir];
    await fs.mkdir(sentDir, { recursive: true });
    await Promise.all(dirs.map(async (dir) => fs.chmod(dir, 0o775)));
    await createService().service.list();
    expect(await Promise.all(dirs.map(modeOf))).toEqual([0o700, 0o700, 0o700]);
  });
});

describe("scheduler queue directory that is not the user's own", () => {
  async function plantedQueue(link = scheduledDir): Promise<{ elsewhere: string; id: string }> {
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-planted-'));
    onTestFinished(async () => {
      await fs.rm(elsewhere, { recursive: true, force: true });
    });
    const id = queueId(3);
    await writeDue(elsewhere, id, 'pending');
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(elsewhere, link);
    return { elsewhere, id };
  }

  it('should return an empty list without creating a missing state directory', async () => {
    expect(await createService().service.list({ status: 'all' })).toEqual([]);
    await expect(fs.stat(mailooState)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32').each(queues)(
    'should refuse to list when the $name directory is a symlink',
    async ({ dir }) => {
      await plantedQueue(dir);
      await expect(createService().service.list({ status: 'all' })).rejects.toThrow(
        /queue directory/,
      );
    },
  );

  it.skipIf(process.platform === 'win32').each(queues)(
    'should leave the pending record alone when the $name directory is a symlink during cancellation',
    async ({ dir }) => {
      const { id } = await plantedQueue(dir);
      if (dir === sentDir) await writeDue(scheduledDir, id, 'pending');
      await expect(createService().service.cancel(id)).rejects.toThrow(/queue directory/);
      expect(await fs.readdir(scheduledDir)).toContain(`${id}.json`);
    },
  );

  it.skipIf(process.getuid === undefined).each(queues)(
    'should refuse to list when another user owns the $name directory',
    async ({ dir }) => {
      await fs.mkdir(sentDir, { recursive: true });
      ownedBySomeoneElse(dir);
      await expect(createService().service.list()).rejects.toThrow(/queue directory/);
    },
  );

  it('should refuse a regular file in place of the sent directory', async () => {
    await fs.mkdir(scheduledDir, { recursive: true });
    await fs.writeFile(sentDir, '');
    await expect(createService().service.list()).rejects.toThrow(/queue directory/);
  });

  it.skipIf(process.platform === 'win32')(
    'should not send from a queue directory that is a symlink',
    async () => {
      const { elsewhere, id } = await plantedQueue();
      const { service, smtp } = createService();
      await expect(service.checkAndSend()).rejects.toThrow(/queue directory/);
      expect(smtp.sendEmail).not.toHaveBeenCalled();
      expect(await fs.readdir(elsewhere)).toEqual([`${id}.json`]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should not send from a sent directory that is a symlink either',
    async () => {
      const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-planted-'));
      onTestFinished(async () => {
        await fs.rm(elsewhere, { recursive: true, force: true });
      });
      await fs.mkdir(scheduledDir, { recursive: true });
      await fs.symlink(elsewhere, path.join(scheduledDir, 'sent'));
      await writeDue(scheduledDir, queueId(4), 'pending');
      const { service, smtp } = createService();
      await expect(service.checkAndSend()).rejects.toThrow(/queue directory/);
      expect(smtp.sendEmail).not.toHaveBeenCalled();
      expect(await fs.readdir(elsewhere)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should not schedule into a queue directory that is a symlink',
    async () => {
      const { elsewhere } = await plantedQueue();
      const before = await fs.readdir(elsewhere);
      const { service } = createService();
      await expect(
        service.schedule('personal', {
          to: ['user@example.com'],
          subject: 'Hello',
          body: 'Body',
          sendAt: daysFromNow(2),
        }),
      ).rejects.toThrow(/queue directory/);
      expect(await fs.readdir(elsewhere)).toEqual(before);
    },
  );

  it.skipIf(process.getuid === undefined)(
    'should reject another user’s queue before counting live schedules or changing permissions',
    async () => {
      await fs.mkdir(scheduledDir, { recursive: true });
      await fs.chmod(scheduledDir, 0o755);
      await writeDue(scheduledDir, queueId(5), 'pending');
      ownedBySomeoneElse(scheduledDir);
      const reads = vi.spyOn(fs, 'readdir');
      await expect(
        createService().service.schedule('personal', {
          to: ['user@example.com'],
          subject: 'Hello',
          body: 'Body',
          sendAt: daysFromNow(2),
        }),
      ).rejects.toThrow(/queue directory/);
      expect(reads.mock.calls.map(([dir]) => dir)).not.toContain(scheduledDir);
      expect(await modeOf(scheduledDir)).toBe(0o755);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid === undefined)(
    'should not send from a queue directory another user owns',
    async () => {
      await fs.mkdir(scheduledDir, { recursive: true });
      await writeDue(scheduledDir, queueId(5), 'pending');
      ownedBySomeoneElse(scheduledDir);
      const { service, smtp } = createService();
      await expect(service.checkAndSend()).rejects.toThrow(/queue directory/);
      expect(smtp.sendEmail).not.toHaveBeenCalled();
    },
  );

  it('should send from a queue directory of its own', async () => {
    await fs.mkdir(scheduledDir, { recursive: true });
    await fs.writeFile(
      path.join(scheduledDir, `${queueId(6)}.json`),
      JSON.stringify(pendingRecord(queueId(6), '2020-01-01T00:00:00.000Z')),
    );
    const { service, smtp } = createService();
    expect((await service.checkAndSend()).sent).toBe(1);
    expect(smtp.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe.skipIf(process.platform === 'win32')('untrusted queue records', () => {
  const id = queueId(MAX_PENDING_SCHEDULES);
  const filename = `${id}.json`;
  const pending = path.join(scheduledDir, filename);
  const outside = path.join(mailooState, filename);

  beforeEach(async () => {
    await fs.mkdir(sentDir, { recursive: true });
    await writeDue(mailooState, id, 'pending');
  });

  it.each(queues)(
    'should omit a linked record in the $name directory from the list',
    async ({ dir }) => {
      await fs.symlink(outside, path.join(dir, filename));
      expect(await createService().service.list({ status: 'all' })).toEqual([]);
    },
  );

  it('should refuse to cancel a linked record without removing it', async () => {
    await fs.symlink(outside, pending);
    await expect(createService().service.cancel(id)).rejects.toThrow(/queue file/);
    expect(await fs.readlink(pending)).toBe(outside);
  });

  it('should not follow a link swapped in between the ownership check and the read', async () => {
    await writeDue(scheduledDir, id, 'pending');
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      const info = await lstat(file, options as { bigint?: false });
      if (file === pending && info.isFile()) {
        await fs.unlink(pending);
        await fs.symlink(outside, pending);
      }
      return info;
    });
    expect(await createService().service.list()).toEqual([]);
    expect(await fs.readlink(pending)).toBe(outside);
  });

  it('should not deliver mail from a linked record', async () => {
    await fs.symlink(outside, pending);
    const { service, smtp } = createService();
    expect(await service.checkAndSend()).toMatchObject({ sent: 0, failed: 1 });
    expect(smtp.sendEmail).not.toHaveBeenCalled();
    expect(await fs.readlink(pending)).toBe(outside);
  });

  it.skipIf(process.getuid === undefined)(
    'should not send a record another user owns',
    async () => {
      await writeDue(scheduledDir, id, 'pending');
      ownedBySomeoneElse(pending);
      const { service, smtp } = createService();
      expect(await service.checkAndSend()).toMatchObject({ sent: 0, failed: 1 });
      expect(smtp.sendEmail).not.toHaveBeenCalled();
    },
  );

  it('should not count a linked record against the live queue limit', async () => {
    await fillQueue(scheduledDir, MAX_PENDING_SCHEDULES - 1, 'pending');
    await fs.symlink(outside, pending);
    const added = await createService().service.schedule('personal', {
      to: ['user@example.com'],
      subject: 'Hello',
      body: 'Body',
      sendAt: daysFromNow(2),
    });
    expect(added.status).toBe('pending');
  });
});
