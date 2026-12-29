/**
 * The writer lease, queued mail and calendar state share this directory. Restrict
 * it on server startup (including read-only) and on separate scheduler checks.
 * Leave a missing directory to its first writer, including the opt-in install counter.
 * If permissions cannot be tightened, report the error without stopping the caller.
 */

import { errnoCode } from '../utils/fs-errors.js';
import { tightenPrivateDir } from '../utils/private-dir.js';
import { xdg } from './xdg.js';

export default async function restrictStateDir(): Promise<void> {
  try {
    await tightenPrivateDir(xdg.state);
  } catch (err) {
    process.stderr.write(
      `[mailoo] could not restrict the state directory to its owner (${errnoCode(err) ?? 'error'})\n`,
    );
  }
}
