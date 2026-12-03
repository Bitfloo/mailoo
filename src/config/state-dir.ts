/**
 * The state directory holds the writer lease, queued mail and calendar state.
 * Whatever runs against it leaves an existing one owner-only first: the server
 * on stdio or HTTP, read-only included, and the scheduler check that cron runs
 * as a separate process. A missing one is not created here: a read-only start
 * writes nothing, and what creates it later makes it owner-only. A directory
 * that cannot be changed does not stop the caller; one line says so.
 */

import { errnoCode } from '../utils/file-claim.js';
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
