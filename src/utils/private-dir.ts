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
import fs from 'node:fs/promises';
import { errnoCode } from './file-claim.js';

export const PRIVATE_DIR_MODE = 0o700;

/**
 * Sets a directory that exists to the owner-only mode when group or others
 * have access to it. A missing directory is not created.
 */
export async function tightenPrivateDir(dir: string): Promise<void> {
  let info: Stats;
  try {
    // lstat: a symlinked directory is the operator's own layout, so its target is left alone.
    info = await fs.lstat(dir);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return;
    throw err;
  }
  // eslint-disable-next-line no-bitwise
  if (info.isDirectory() && (info.mode & 0o077) !== 0) {
    await fs.chmod(dir, PRIVATE_DIR_MODE);
  }
}

/** Creates the directory for its owner only, or tightens it when it exists. */
export default async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await tightenPrivateDir(dir);
}
