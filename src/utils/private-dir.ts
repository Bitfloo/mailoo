/**
 * A directory only its owner can enter, for state that holds mail bodies,
 * queue entries and the writer lease.
 *
 * `mkdir` applies its mode to the directories it creates, and only those: one
 * left by an older version, or by another tool, keeps the mode it has. The
 * mode is therefore set again on an existing directory. A parent that already
 * existed is not touched; a missing parent is created for the owner alone, as
 * the XDG base directory specification asks.
 */

import type { Stats } from 'node:fs';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PRIVATE_FILE_MODE } from './atomic-write.js';

export const PRIVATE_DIR_MODE = 0o700;

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

// Where there is no O_NOFOLLOW, modes are not enforced either.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** What a path that is a symlink, or not a directory, gives for an open that refuses both. */
const LEFT_ALONE = new Set(['ELOOP', 'EMLINK', 'ENOTDIR', 'ENOENT']);

/**
 * Sets a directory that exists to the owner-only mode when group or others
 * have access to it. A missing directory is not created. The directory is
 * opened without following a symlink and changed through that handle, so a
 * path swapped for a symlink in between cannot send the change elsewhere. A
 * symlinked directory is the operator's own layout and is left as it is.
 */
export async function tightenPrivateDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: fs.FileHandle;
  try {
    // eslint-disable-next-line no-bitwise
    handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW);
  } catch (err) {
    const code = errnoCode(err);
    if (code !== undefined && LEFT_ALONE.has(code)) return;
    throw err;
  }
  try {
    const info = await handle.stat();
    // eslint-disable-next-line no-bitwise
    if ((info.mode & 0o077) !== 0) await handle.chmod(PRIVATE_DIR_MODE);
  } finally {
    await handle.close();
  }
}

/** Creates the directory for its owner only, or tightens it when it exists. */
export default async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await tightenPrivateDir(dir);
}

/**
 * Throws when a directory that exists is a symlink, is not a directory, or
 * belongs to another user: a directory that anything is read from and then
 * acted on must be one this user made. A missing directory passes. The error
 * names no path.
 */
export async function assertOwnDirectory(dir: string, what: string): Promise<void> {
  let info: Stats;
  try {
    info = await fs.lstat(dir);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return;
    throw err;
  }
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(
      `The ${what} is a symbolic link, is not a directory, or belongs to another user`,
    );
  }
}

export async function ensureAttachmentDirectory(dir: string): Promise<void> {
  const description = 'calendar attachments directory';
  await assertOwnDirectory(dir, description);
  await ensurePrivateDir(dir);
  await assertOwnDirectory(dir, description);
}

export async function restrictFileMode(handle: fs.FileHandle, mode: number): Promise<void> {
  // eslint-disable-next-line no-bitwise
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) await handle.chmod(PRIVATE_FILE_MODE);
}

/**
 * Sets a file that exists to the owner-only mode when group or others have
 * access to it. Not followed through a symlink, never waited on, and a file
 * that cannot be changed (another user's) is left as it is.
 */
export async function tightenPrivateFile(file: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: fs.FileHandle;
  try {
    // eslint-disable-next-line no-bitwise
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
  } catch {
    return;
  }
  try {
    const info = await handle.stat();
    if (info.isFile()) await restrictFileMode(handle, info.mode);
  } catch {
    // Another user's file: not ours to change.
  } finally {
    await handle.close();
  }
}

/** Sets the regular files directly in a directory to owner-only: an earlier version left them readable. */
export async function tightenFilesIn(dir: string): Promise<void> {
  const names = await fs.readdir(dir);
  await Promise.all(names.map(async (name) => tightenPrivateFile(path.join(dir, name))));
}

/**
 * Writes a file for its owner only, without following a symlink at the path.
 * An existing regular file is replaced and set to owner-only; a symlink is refused.
 */
export async function writePrivateFile(file: string, data: string | Uint8Array): Promise<void> {
  // eslint-disable-next-line no-bitwise -- open flags are a bitmask
  const flags = constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW;
  const handle = await fs.open(file, flags, PRIVATE_FILE_MODE);
  try {
    await handle.truncate(0);
    await handle.writeFile(data);
    await restrictFileMode(handle, (await handle.stat()).mode);
  } finally {
    await handle.close();
  }
}
