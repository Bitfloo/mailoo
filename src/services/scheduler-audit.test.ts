import fs from 'node:fs/promises';

import { readAuditEntries } from '../test-support/audit-home.js';
import {
  createService,
  pendingRecord,
  stateHome,
  withDueQueue,
} from '../test-support/scheduler-fixtures.js';
import type { AuditEntry } from '../types/index.js';

/** The entries one check adds, without their time. */
async function auditedBy(check: () => Promise<unknown>): Promise<Omit<AuditEntry, 'ts'>[]> {
  const home = { dir: stateHome, restore: async () => undefined };
  const before = (await readAuditEntries(home)).length;
  await check();
  return (await readAuditEntries(home)).slice(before).map(({ ts, ...entry }) => entry);
}

// cron sends with no tool call and no client watching, so the log is the only record of it.
describe('scheduled delivery audit log', () => {
  it('should record a delivery with its recipients, the refused ones and the schedule id', async () => {
    await withDueQueue(async ({ queueDir, id, pendingPath }) => {
      const copies = { cc: ['copy@example.com'], bcc: ['hidden@example.com'] };
      const record = { ...pendingRecord(id, '2020-01-01T00:00:00Z'), ...copies };
      await fs.writeFile(pendingPath, JSON.stringify(record));
      const { service, smtp } = createService(queueDir);
      smtp.sendEmail.mockResolvedValue({
        messageId: '<m@example.com>',
        rejected: ['x@example.com'],
      });
      expect(await auditedBy(async () => service.checkAndSend())).toEqual([
        {
          tool: 'scheduled_send',
          account: 'personal',
          params: {
            scheduleId: id,
            to: ['user@example.com'],
            ...copies,
            subject: 'Hello',
            rejected: ['x@example.com'],
          },
          result: 'ok',
        },
      ]);
    });
  });

  it('should record a failed delivery as an error with the reason', async () => {
    await withDueQueue(async ({ queueDir }) => {
      const { service, smtp } = createService(queueDir);
      smtp.sendEmail.mockRejectedValue(new Error('smtp down'));
      const [entry] = await auditedBy(async () => service.checkAndSend());
      expect({ result: entry?.result, error: entry?.error }).toEqual({
        result: 'error',
        error: 'smtp down',
      });
    });
  });

  it('should record nothing for an email the rate limit holds back', async () => {
    const { default: RateLimitError } = await import('../safety/rate-limit-error.js');
    await withDueQueue(async ({ queueDir }) => {
      const { service, smtp } = createService(queueDir);
      smtp.sendEmail.mockRejectedValue(new RateLimitError('personal'));
      expect(await auditedBy(async () => service.checkAndSend())).toEqual([]);
    });
  });
});
