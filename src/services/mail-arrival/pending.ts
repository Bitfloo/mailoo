import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { xdg } from '../../config/xdg.js';
import { mcpLog } from '../../logging.js';
import { parseMessageUid } from '../../safety/validation.js';
import { PRIVATE_FILE_MODE } from '../../utils/atomic-write.js';
import { errnoCode } from '../../utils/file-claim.js';
import { messageUidKey } from '../../utils/mailbox-identity.js';
import ensurePrivateDir, { assertOwnDirectory } from '../../utils/private-dir.js';

const FOLDER = 'pending-filings';
const directory = () => path.join(xdg.state, FOLDER);

interface Filing {
  account: string;
  mailbox: string;
  uidValidity?: string;
  uid: string;
  flag: boolean;
  destination?: string;
}

export async function warnAboutPending(): Promise<void> {
  const dir = directory();
  try {
    await assertOwnDirectory(dir, FOLDER);
    const entries = await fs.readdir(dir);
    if (entries.some((name) => name.endsWith('.json'))) {
      await mcpLog(
        'warning',
        'mail-arrival',
        `Review ${FOLDER} in the state directory before repeating any interrupted filing.`,
      );
    }
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') {
      await mcpLog('warning', 'mail-arrival', `Cannot inspect ${FOLDER} in the state directory.`);
    }
  }
}

// A MOVE can copy mail before losing its reply. A reservation must survive a process crash,
// even when a later classification suggests a different destination for the same source UID.
export async function reserveFiling(filing: Filing): Promise<string | undefined> {
  const { account, mailbox, uidValidity, uid } = filing;
  try {
    parseMessageUid(uidValidity ?? '', 'UIDVALIDITY');
    parseMessageUid(uid);
  } catch {
    await mcpLog(
      'warning',
      'mail-arrival',
      'Filing held because UIDVALIDITY or UID is unavailable or invalid.',
    );
    return undefined;
  }
  const key = createHash('sha256')
    .update(messageUidKey(account, mailbox, uidValidity, uid))
    .digest('hex');
  const dir = directory();
  const file = path.join(dir, `${key}.json`);
  try {
    await assertOwnDirectory(dir, FOLDER);
    await ensurePrivateDir(dir);
    await assertOwnDirectory(dir, FOLDER);
    await fs.writeFile(file, JSON.stringify(filing), {
      flag: 'wx',
      mode: PRIVATE_FILE_MODE,
      flush: true,
    });
    return file;
  } catch (error) {
    const reason = errnoCode(error) === 'EEXIST' ? 'already pending' : 'cannot save intent';
    await mcpLog(
      'warning',
      'mail-arrival',
      `Filing held (${reason}). Check ${FOLDER}/${key}.json before retrying.`,
    );
    return undefined;
  }
}

export async function clearFiling(file: string): Promise<void> {
  try {
    await assertOwnDirectory(path.dirname(file), FOLDER);
    await fs.unlink(file);
  } catch {
    await mcpLog(
      'warning',
      'mail-arrival',
      `Could not clear ${FOLDER}/${path.basename(file)}. Verify the result before retrying.`,
    );
  }
}
