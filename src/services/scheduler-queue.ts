import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import restrictStateDir from '../config/state-dir.js';
import type { ScheduledEmail } from '../types/index.js';
import isEnoent from '../utils/fs-errors.js';
import ensurePrivateDir, { assertOwnDirectory, tightenPrivateDir } from '../utils/private-dir.js';

/** Beside `<id>.json`. Exclusive create (`wx`) is the only claim. */
export const SCHEDULE_CLAIM_SUFFIX = '.lock';

/** crypto.randomUUID() values. Anything else is not a safe filename. */
const SCHEDULE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function scheduleIdFromFilename(filename: string): string | undefined {
  if (!filename.endsWith('.json')) return undefined;
  const id = filename.slice(0, -'.json'.length);
  if (!SCHEDULE_ID_RE.test(id)) return undefined;
  return id;
}

export function queueFile(dir: string, id: string): string {
  if (!SCHEDULE_ID_RE.test(id)) {
    throw new Error('Schedule id is not valid');
  }
  return path.resolve(dir, `${id}.json`);
}

export function lockFile(dir: string, id: string): string {
  if (!SCHEDULE_ID_RE.test(id)) {
    throw new Error('Schedule id is not valid');
  }
  return path.resolve(dir, `${id}${SCHEDULE_CLAIM_SUFFIX}`);
}

export async function prepareQueue(
  pendingDir: string,
  sentDir: string,
  mode: 'existing' | 'create',
): Promise<void> {
  // CLI processes skip server startup. Restrict each parent before inspecting the child
  // so group members cannot swap directories. Listing must not create a missing queue.
  await restrictStateDir();
  const prepare = mode === 'create' ? ensurePrivateDir : tightenPrivateDir;
  await assertOwnDirectory(pendingDir, 'scheduled queue directory');
  await prepare(pendingDir);
  await assertOwnDirectory(sentDir, 'scheduled queue directory');
  await prepare(sentDir);
}

export async function readQueueRecord(filePath: string): Promise<ScheduledEmail> {
  const info = await fs.lstat(filePath);
  const uid = process.getuid?.();
  if (!info.isFile() || (uid !== undefined && info.uid !== uid)) {
    throw new Error('The scheduled queue file is not a regular file owned by this user');
  }
  // Refuse a link swapped in after lstat, even in a queue that used to be writable by others.
  // eslint-disable-next-line no-bitwise -- open flags are a bitmask
  const flag = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
  return JSON.parse(await fs.readFile(filePath, { encoding: 'utf8', flag })) as ScheduledEmail;
}

export async function readQueueRecordIfPresent(
  filePath: string,
): Promise<ScheduledEmail | undefined> {
  try {
    return await readQueueRecord(filePath);
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

export async function listQueueRecords(dirPath: string): Promise<ScheduledEmail[]> {
  const emails: ScheduledEmail[] = [];
  try {
    const files = await fs.readdir(dirPath);
    // eslint-disable-next-line no-restricted-syntax
    for (const file of files) {
      const id = scheduleIdFromFilename(file);
      if (!id) continue; // eslint-disable-line no-continue
      try {
        const scheduled = await readQueueRecord(queueFile(dirPath, id)); // eslint-disable-line no-await-in-loop
        if (scheduled.id !== id) continue; // eslint-disable-line no-continue
        emails.push(scheduled);
      } catch {
        // Skip corrupted files
      }
    }
  } catch {
    // Directory may not exist yet
  }
  return emails;
}
