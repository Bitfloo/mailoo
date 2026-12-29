/**
 * Cross-process claims on a lock file.
 *
 * Exclusive create (`wx`) is the only claim. A holder that works longer than
 * the stale window refreshes the lock's mtime; a lock whose mtime is older
 * than that window belonged to a dead holder and may be taken. Release deletes
 * the lock only while it still holds this holder's token.
 */

import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';

import { PRIVATE_FILE_MODE } from './atomic-write.js';
import { restrictFileMode, tightenPrivateFile } from './private-dir.js';

export function errnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const { code } = err as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

/** Owner-only, like the rest of the state directory the lock sits in. */
async function createClaim(lockPath: string, token: string): Promise<boolean> {
  try {
    await fs.writeFile(lockPath, token, { flag: 'wx', mode: PRIVATE_FILE_MODE });
    return true;
  } catch (err) {
    if (errnoCode(err) === 'EEXIST') {
      // A lock an earlier version left readable by others is set to owner-only, without following a symlink.
      await tightenPrivateFile(lockPath);
      return false;
    }
    throw err;
  }
}

/** One boundary for both reads, so the first check and the re-check after parking agree. */
function claimIsStale(age: number, staleMs: number): boolean {
  return age > staleMs;
}

async function claimAge(lockPath: string, now: number): Promise<number | undefined> {
  try {
    const stat = await fs.lstat(lockPath);
    return stat.isFile() ? now - stat.mtimeMs : undefined;
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

async function stealStaleClaim(
  lockPath: string,
  staleMs: number,
  now: number,
  token: string,
): Promise<boolean> {
  const parked = `${lockPath}.${crypto.randomUUID()}`;
  try {
    await fs.rename(lockPath, parked);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return false;
    throw err;
  }
  try {
    const age = await claimAge(parked, now);
    if (age === undefined || !claimIsStale(age, staleMs)) {
      try {
        // rename would replace a claim created after the park.
        await fs.link(parked, lockPath);
      } catch (err) {
        if (errnoCode(err) !== 'EEXIST') throw err;
      }
      return false;
    }
    return await createClaim(lockPath, token);
  } finally {
    await fs.unlink(parked).catch(() => undefined);
  }
}

/** The holder's token, or undefined while a live holder has the lock. */
export async function acquireClaim(
  lockPath: string,
  staleMs: number,
  now = Date.now(),
): Promise<string | undefined> {
  const token = crypto.randomUUID();
  if (await createClaim(lockPath, token)) return token;
  const age = await claimAge(lockPath, now);
  if (age === undefined) {
    return (await createClaim(lockPath, token)) ? token : undefined;
  }
  if (!claimIsStale(age, staleMs)) return undefined;
  return (await stealStaleClaim(lockPath, staleMs, now, token)) ? token : undefined;
}

const CLAIM_ACCESS = process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY;
// eslint-disable-next-line no-bitwise
const CLAIM_FLAGS = CLAIM_ACCESS | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);

// A stale holder must never refresh its successor's file. Keep the token check,
// mode change and timestamp on one descriptor even if the path changes.
async function heldClaim(lockPath: string, token: string, renewAt?: number): Promise<boolean> {
  try {
    if (!(await fs.lstat(lockPath)).isFile()) return false;
    await using handle = await fs.open(lockPath, CLAIM_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size !== Buffer.byteLength(token)) return false;
    if ((await handle.readFile('utf8')) !== token) return false;
    if (renewAt !== undefined) {
      await restrictFileMode(handle, info.mode);
      const at = new Date(renewAt);
      await handle.utimes(at, at);
    }
    const current = await fs.lstat(lockPath);
    return current.dev === info.dev && current.ino === info.ino;
  } catch (err) {
    if (['ENOENT', 'ELOOP', 'EMLINK', 'ENOTDIR'].includes(errnoCode(err) ?? '')) return false;
    throw err;
  }
}

export async function renewClaim(lockPath: string, token: string, now: number): Promise<boolean> {
  return heldClaim(lockPath, token, now);
}

export function startClaimRenewal(
  lockPath: string,
  token: string,
  everyMs: number,
): () => Promise<void> {
  let running: Promise<boolean> | undefined;
  const timer = setInterval(async () => {
    running ??= renewClaim(lockPath, token, Date.now())
      .catch(() => false)
      .finally(() => {
        running = undefined;
      });
    return running;
  }, everyMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}

export async function releaseClaim(lockPath: string, token: string): Promise<void> {
  if (!(await heldClaim(lockPath, token))) return;
  try {
    await fs.unlink(lockPath);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') throw err;
  }
}
