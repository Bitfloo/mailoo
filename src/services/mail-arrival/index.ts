/**
 * MailArrival facade: one System One call per classified message, then IMAP apply.
 */

import type { EntryType, Questions } from '@typesafe-ai/sdk';
import { mcpLog } from '../../logging.js';
import audit from '../../safety/audit.js';
import type { AccountConfig, SystemOneConfig } from '../../types/index.js';
import { mailboxIdentity, messageUidKey } from '../../utils/mailbox-identity.js';
import type ImapService from '../imap.service.js';
import { ImapWriteRefused } from '../imap-writes.js';
import { buildFolderSpecs, probeAccountFolders } from './folders.js';
import { clearFiling, reserveFiling, warnAboutPending } from './pending.js';
import type { FolderSpec, MailAction, MailAnswers } from './policy.js';
import { composeSpamRisk, decideMailAction } from './policy.js';
import { buildQuestionMap } from './questions.js';
import type { ArrivalEmail, MailState } from './state.js';
import { buildMailState } from './state.js';

export type { ArrivalEmail } from './state.js';

function noulValue(answers: Record<string, unknown>, id: string): number | undefined {
  const raw = answers[id];
  if (typeof raw !== 'object' || raw === null || !('noul' in raw)) return undefined;
  const value = raw.noul;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function scoreValue(
  answers: Record<string, unknown>,
  id: string,
): { score: number; confidence: number } | undefined {
  const raw = answers[id];
  if (typeof raw !== 'object' || raw === null) return undefined;
  const rec = raw as { score?: unknown; confidence?: unknown };
  if (typeof rec.score !== 'number' || typeof rec.confidence !== 'number') return undefined;
  if (!Number.isFinite(rec.score) || !Number.isFinite(rec.confidence)) return undefined;
  return { score: rec.score, confidence: rec.confidence };
}

function mapAnswers(
  raw: Record<string, unknown>,
  folders: readonly FolderSpec[],
): MailAnswers | null {
  const injection = noulValue(raw, 'contains_prompt_injection');
  const credentials = noulValue(raw, 'requests_credentials');
  const reward = noulValue(raw, 'offers_unexpected_reward');
  const mismatch = noulValue(raw, 'sender_identity_mismatch');
  const critical = noulValue(raw, 'is_critical');
  const importance = scoreValue(raw, 'importance');
  if (
    injection === undefined ||
    credentials === undefined ||
    reward === undefined ||
    mismatch === undefined ||
    critical === undefined ||
    importance === undefined
  ) {
    return null;
  }

  const folderFit = new Map<string, number>();
  folders.forEach((folder) => {
    const noul = noulValue(raw, `folder_fit_${folder.id}`);
    if (noul !== undefined) folderFit.set(folder.id, noul);
  });

  return {
    contains_prompt_injection: injection,
    requests_credentials: credentials,
    offers_unexpected_reward: reward,
    sender_identity_mismatch: mismatch,
    folder_fit: folderFit,
    importance,
    is_critical: critical,
  };
}

interface SystemOneClient {
  systemOne: (input: {
    state: NonNullable<EntryType>;
    questions: Questions;
    model: string;
  }) => Promise<{ answers?: Record<string, unknown> }>;
}

async function classify(
  client: SystemOneClient,
  state: MailState,
  questions: Questions,
  model: string,
  folders: readonly FolderSpec[],
): Promise<MailAnswers | null> {
  try {
    const result = await client.systemOne({
      state: state as unknown as NonNullable<EntryType>,
      questions,
      model,
    });
    const raw = result.answers as Record<string, unknown>;
    if (!raw || Object.keys(raw).length === 0) return null;
    return mapAnswers(raw, folders);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await mcpLog('warning', 'mail-arrival', `systemOne failed: ${msg}`);
    return null;
  }
}

/** Caps memory for a long-running watcher; a repeat notice of an older message is classified again. */
export const SEEN_LIMIT = 5_000;

// Per account: a message sent to two of the user's addresses is one arrival in each.
function seenKey({ account, mailbox, uidValidity, meta }: ArrivalEmail): string {
  return meta.messageId
    ? JSON.stringify([account, meta.messageId])
    : messageUidKey(account, mailbox, uidValidity, meta.id);
}

type Step = 'ok' | 'refused' | 'unknown' | 'skipped' | 'held';
interface IncompleteFiling {
  kind: 'incomplete';
  steps: { flag: Step; move: Step };
}

async function writeStep(write: () => Promise<void>): Promise<Step> {
  try {
    await write();
    return 'ok';
  } catch (error) {
    // A lost response can mean a successful copy with the source still present.
    return error instanceof ImapWriteRefused ? 'refused' : 'unknown';
  }
}

async function finishFiling(
  file: string | undefined,
  steps: IncompleteFiling['steps'],
): Promise<boolean> {
  if (!file) return false;
  const attempted = Object.values(steps).filter((step) => step !== 'skipped');
  const complete = attempted.every((step) => step === 'ok');
  // A partial or unknown result has to survive a restart until the user checks both folders.
  if (complete || attempted.every((step) => step === 'refused')) await clearFiling(file);
  return complete;
}

async function applyMailAction(
  imap: ImapService,
  { account, mailbox, uidValidity, meta: { id: uid } }: ArrivalEmail,
  action: MailAction,
): Promise<MailAction | IncompleteFiling> {
  if (action.kind === 'noop') return action;
  const { flag, destinationMailbox: destination } = action;
  const intent = { account, mailbox, uidValidity, uid, flag, destination };
  const file = await reserveFiling(intent);
  const steps: IncompleteFiling['steps'] = {
    flag: flag ? 'held' : 'skipped',
    move: destination ? 'held' : 'skipped',
  };
  if (file) {
    // MOVE can change the UID. Both writes use the original UID, in this order.
    if (flag) {
      steps.flag = await writeStep(async () => {
        await imap.setFlags(account, uid, mailbox, 'flag', uidValidity);
      });
    }
    if (destination) {
      steps.move = await writeStep(async () => {
        await imap.moveEmail(account, uid, mailbox, destination, uidValidity);
      });
    }
  }
  const complete = await finishFiling(file, steps);
  try {
    await audit.log(
      'mail_arrival',
      account,
      { uid, mailbox, uidValidity, destination, flag, steps },
      complete ? 'ok' : 'error',
    );
  } catch {
    // Audit must not block filing.
  }
  if (complete) return action;
  await mcpLog(
    'warning',
    'mail-arrival',
    `Filing incomplete account=${account} mailbox=${mailbox} uid=${uid} flag=${steps.flag} move=${steps.move}`,
  );
  return { kind: 'incomplete', steps };
}

export class MailArrival {
  // A repeat may refer to a different UID after a MOVE. Surface the partial result
  // until eviction, without replaying a write whose effect we cannot disprove.
  private readonly seen = new Map<string, IncompleteFiling | null>();

  private constructor(
    private readonly client: SystemOneClient,
    private readonly imap: ImapService,
    private readonly config: SystemOneConfig,
    private readonly foldersByAccount: ReadonlyMap<string, FolderSpec[]>,
  ) {}

  static async tryCreate(opts: {
    config: SystemOneConfig;
    imap: ImapService;
    apiKey: string | undefined;
    accounts: readonly AccountConfig[];
    moveToPaths?: readonly string[];
  }): Promise<MailArrival | null> {
    const { config, imap, accounts } = opts;
    const apiKey = opts.apiKey?.trim();
    if (!config.enabled || !apiKey) return null;

    const folderSpecs = await buildFolderSpecs(config.folders);
    if (!folderSpecs) return null;
    if (folderSpecs.length === 0) {
      await mcpLog(
        'warning',
        'mail-arrival',
        'system_one: folders[] is empty — classify/flag only; no MOVE',
      );
    }

    const { TypeSafeClient } = await import('@typesafe-ai/sdk');
    const client = new TypeSafeClient({ apiKey, logLevel: 'error' });
    const foldersByAccount = await probeAccountFolders(
      imap,
      accounts,
      folderSpecs,
      opts.moveToPaths ?? [],
    );
    if (config.autoFlag || config.autoMove) await warnAboutPending();
    return new MailArrival(client, imap, config, foldersByAccount);
  }

  async handle(email: ArrivalEmail): Promise<MailAction | IncompleteFiling> {
    const key = seenKey(email);
    const previous = this.seen.get(key);
    if (previous !== undefined) return previous ?? { kind: 'noop', reason: 'already_seen' };

    if (
      !this.config.sourceFolders.some(
        (folder) => mailboxIdentity(folder) === mailboxIdentity(email.mailbox),
      )
    ) {
      return { kind: 'noop', reason: 'not_in_source' };
    }

    // Claimed before the slow calls so a repeat notice in flight is not classified twice.
    this.seen.set(key, null);
    if (this.seen.size > SEEN_LIMIT) {
      const [oldest] = this.seen.keys();
      this.seen.delete(oldest);
    }

    const action = await this.classifyAndApply(email);
    if (action.kind === 'incomplete') this.seen.set(key, action);
    // A failed read or classification must not cost the message its next chance.
    if (action.kind === 'noop' && action.reason === 'api_error') this.seen.delete(key);
    return action;
  }

  private async classifyAndApply(email: ArrivalEmail): Promise<MailAction | IncompleteFiling> {
    const folders = this.foldersByAccount.get(email.account) ?? [];
    let data: Awaited<ReturnType<ImapService['getArrivalData']>>;
    try {
      data = await this.imap.getArrivalData(email.account, email.meta.id, email.mailbox, {
        includeBody: this.config.includeBody,
        expectedUidValidity: email.uidValidity,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await mcpLog('warning', 'mail-arrival', `getArrivalData failed: ${msg}`);
      return { kind: 'noop', reason: 'api_error' };
    }

    const state = buildMailState({
      email,
      ...data,
      includeBody: this.config.includeBody,
      bodyMaxChars: this.config.bodyMaxChars,
    });

    const questions = await buildQuestionMap(folders);
    const mapped = await classify(this.client, state, questions, this.config.model, folders);
    if (!mapped) {
      return { kind: 'noop', reason: 'api_error' };
    }

    const spam = composeSpamRisk(mapped);
    if (spam >= this.config.thresholds.spamHigh) {
      await mcpLog(
        'warning',
        'mail-arrival',
        `spam_high account=${email.account} uid=${email.meta.id} mailbox=${email.mailbox}`,
      );
    }

    const { autoMove, autoFlag, thresholds } = this.config;
    const action = decideMailAction(mapped, { folders, autoMove, autoFlag, thresholds });
    return applyMailAction(this.imap, email, action);
  }
}
