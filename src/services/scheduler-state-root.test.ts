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
  pendingRecord,
  scheduledDir,
  stateHome,
  writeDue,
} from '../test-support/scheduler-fixtures.js';

const mailooState = path.join(stateHome, 'mailoo');

async function modeOf(target: string): Promise<number> {
  // eslint-disable-next-line no-bitwise
  return (await fs.stat(target)).mode & 0o777;
}

async function reset(): Promise<void> {
  await fs.rm(mailooState, { recursive: true, force: true });
}

afterEach(async () => {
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

  // `mailoo scheduler list` is a process of its own too.
  it('should set a state root left at 0775 to owner-only when the queue is listed', async () => {
    await fs.mkdir(scheduledDir, { recursive: true });
    await fs.chmod(mailooState, 0o775);
    const { service } = createService();
    await service.list();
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
});

describe("scheduler queue directory that is not the user's own", () => {
  async function plantedQueue(): Promise<{ elsewhere: string; id: string }> {
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-planted-'));
    onTestFinished(async () => {
      await fs.rm(elsewhere, { recursive: true, force: true });
    });
    const id = queueId(3);
    await writeDue(elsewhere, id, 'pending');
    await fs.mkdir(mailooState, { recursive: true });
    await fs.symlink(elsewhere, scheduledDir);
    return { elsewhere, id };
  }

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

  it.skipIf(process.platform === 'win32').each(['pending', 'sent', 'all'] as const)(
    'should not list %s records from a queue directory that is a symlink',
    async (status) => {
      await plantedQueue();
      const { service } = createService();
      await expect(service.list({ status })).rejects.toThrow(/queue directory/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should not list from a sent directory that is a symlink either',
    async () => {
      const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-planted-'));
      onTestFinished(async () => {
        await fs.rm(elsewhere, { recursive: true, force: true });
      });
      await fs.mkdir(scheduledDir, { recursive: true });
      await fs.symlink(elsewhere, path.join(scheduledDir, 'sent'));
      const { service } = createService();
      await expect(service.list({ status: 'sent' })).rejects.toThrow(/queue directory/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should not cancel in a queue directory that is a symlink',
    async () => {
      const { elsewhere, id } = await plantedQueue();
      const { service, imap } = createService();
      await expect(service.cancel(id)).rejects.toThrow(/queue directory/);
      expect(await fs.readdir(elsewhere)).toEqual([`${id}.json`]);
      expect(imap.deleteEmail).not.toHaveBeenCalled();
    },
  );

  // A read-only start may list the queue and must write nothing.
  it('should list nothing and create nothing when there is no state directory', async () => {
    const { service } = createService();
    expect(await service.list({ status: 'all' })).toEqual([]);
    await expect(fs.stat(mailooState)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // Changing an owner needs root, so the other owner is simulated on the first lstat of the queue.
  it.skipIf(process.platform === 'win32' || process.getuid === undefined)(
    'should not send from a queue directory another user owns',
    async () => {
      await fs.mkdir(scheduledDir, { recursive: true });
      await writeDue(scheduledDir, queueId(5), 'pending');
      const lstat = fs.lstat.bind(fs);
      vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
        const info = await lstat(target, options as { bigint?: false });
        if (String(target) !== scheduledDir) return info;
        return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
          uid: (process.getuid?.() ?? 0) + 1,
        });
      });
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
