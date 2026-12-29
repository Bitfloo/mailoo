import type { FileHandle } from 'node:fs/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import trackClaimRenewal from '../test-support/claim-renewal.js';
import queueId from '../test-support/queue-id.js';
import {
  createService,
  SCHEDULE_CLAIM_SUFFIX,
  STALE_LOCK_MS,
  writeDue,
} from '../test-support/scheduler-fixtures.js';

describe('overlapping queue checks', () => {
  it('sends a due email once when a second check runs while SMTP is still sending', async () => {
    const expectRenewal = trackClaimRenewal();
    const queueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-renew-'));
    const id = queueId(2);
    const lockPath = path.join(queueDir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
    const first = createService(queueDir);
    let releaseSend: (value: { messageId: string }) => void = () => {};
    const pending = new Promise<{ messageId: string }>((resolve) => {
      releaseSend = resolve;
    });
    let markSending: () => void = () => {};
    const sendStarted = new Promise<void>((resolve) => {
      markSending = resolve;
    });
    first.smtp.sendEmail.mockImplementation(async () => {
      markSending();
      return pending;
    });
    let sending: Promise<unknown> = Promise.resolve();
    try {
      await writeDue(queueDir, id, 'pending');
      sending = first.service.checkAndSend();
      await sendStarted;
      await expectRenewal(lockPath, STALE_LOCK_MS - 1);
      const second = createService(queueDir);
      await second.service.checkAndSend();
      releaseSend({ messageId: '<scheduled@example.com>' });
      await sending;
      const calls =
        first.smtp.sendEmail.mock.calls.length + second.smtp.sendEmail.mock.calls.length;
      const sent = await first.service.list({ status: 'sent' });
      expect({ calls, sent: sent.length, timers: vi.getTimerCount() }).toEqual({
        calls: 1,
        sent: 1,
        timers: 0,
      });
    } finally {
      releaseSend({ messageId: '<scheduled@example.com>' });
      await sending.catch(() => undefined);
      vi.useRealTimers();
      await fs.rm(queueDir, { recursive: true, force: true });
    }
  });

  // The sent record is the commit point. A claim that went stale while it is
  // written would let a second check send the email again.
  it('should keep renewing the claim while the sent record is written', async () => {
    const expectRenewal = trackClaimRenewal();
    const queueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-renew-record-'));
    const id = queueId(9);
    const lockPath = path.join(queueDir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
    const probe = await fs.open(os.devNull, 'r');
    const proto = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const handleWrite = proto.writeFile;
    let markWriting: () => void = () => {};
    const writing = new Promise<void>((resolve) => {
      markWriting = resolve;
    });
    let releaseWrite: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const spy = vi.spyOn(proto, 'writeFile').mockImplementation(async function heldWrite(
      this: FileHandle,
      data,
      options,
    ) {
      if (typeof data === 'string' && data.includes('"status": "sent"')) {
        markWriting();
        await released;
      }
      return handleWrite.call(this, data, options);
    });
    let checking: Promise<unknown> = Promise.resolve();
    try {
      await writeDue(queueDir, id, 'pending');
      const { service } = createService(queueDir);
      checking = service.checkAndSend();
      await writing;
      await expectRenewal(lockPath, STALE_LOCK_MS - 1);
      releaseWrite();
      await checking;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      releaseWrite();
      await checking.catch(() => undefined);
      spy.mockRestore();
      vi.useRealTimers();
      await fs.rm(queueDir, { recursive: true, force: true });
    }
  });

  it('does not remove the new holder lock when the previous holder finishes', async () => {
    const queueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-release-'));
    const id = queueId(3);
    const lockPath = path.join(queueDir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
    const stolen = 'stolen-holder';
    const { service, smtp } = createService(queueDir);
    let releaseSend: (value: { messageId: string }) => void = () => {};
    const pending = new Promise<{ messageId: string }>((resolve) => {
      releaseSend = resolve;
    });
    smtp.sendEmail.mockReturnValue(pending);
    let sending: Promise<unknown> = Promise.resolve();
    try {
      await writeDue(queueDir, id, 'pending');
      sending = service.checkAndSend();
      await vi.waitFor(() => {
        expect(smtp.sendEmail).toHaveBeenCalledTimes(1);
      });
      await fs.unlink(lockPath);
      await fs.writeFile(lockPath, stolen, { flag: 'wx' });
      releaseSend({ messageId: '<scheduled@example.com>' });
      await sending;
      expect(await fs.readFile(lockPath, 'utf8')).toBe(stolen);
    } finally {
      releaseSend({ messageId: '<scheduled@example.com>' });
      await sending.catch(() => undefined);
      await fs.rm(queueDir, { recursive: true, force: true });
    }
  });

  it('leaves a newer claim in place when a stale claim is restored', async () => {
    const queueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-restore-'));
    const id = queueId(4);
    const lockPath = path.join(queueDir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
    const newer = 'newer-holder';
    const originalRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await originalRename(from, to);
      if (String(from) === lockPath) {
        const fresh = new Date();
        await fs.utimes(to, fresh, fresh);
        await fs.writeFile(lockPath, newer, { flag: 'wx' });
      }
    });
    try {
      await writeDue(queueDir, id, 'sending');
      await fs.writeFile(lockPath, 'abandoned', { flag: 'wx' });
      const abandonedAt = new Date(Date.now() - STALE_LOCK_MS - 1000);
      await fs.utimes(lockPath, abandonedAt, abandonedAt);
      const { service } = createService(queueDir);
      const result = await service.checkAndSend();
      expect(await fs.readFile(lockPath, 'utf8')).toBe(newer);
      expect(result.errors).toEqual([]);
    } finally {
      spy.mockRestore();
      await fs.rm(queueDir, { recursive: true, force: true });
    }
  });

  // No newer claim here, so only the age check after parking stops the take-over.
  it('should put back and not send past a parked claim its holder renewed meanwhile', async () => {
    const queueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-sched-renewed-'));
    const id = queueId(4);
    const lockPath = path.join(queueDir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
    const originalRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await originalRename(from, to);
      if (String(from) === lockPath) {
        const renewed = new Date();
        await fs.utimes(to, renewed, renewed);
      }
    });
    try {
      await writeDue(queueDir, id, 'sending');
      await fs.writeFile(lockPath, 'renewing', { flag: 'wx' });
      const lateRenewal = new Date(Date.now() - STALE_LOCK_MS - 1000);
      await fs.utimes(lockPath, lateRenewal, lateRenewal);
      const { service, smtp } = createService(queueDir);
      await service.checkAndSend();
      expect({
        lock: await fs.readFile(lockPath, 'utf8').catch(() => 'gone'),
        sends: smtp.sendEmail.mock.calls.length,
      }).toEqual({ lock: 'renewing', sends: 0 });
    } finally {
      spy.mockRestore();
      await fs.rm(queueDir, { recursive: true, force: true });
    }
  });
});
