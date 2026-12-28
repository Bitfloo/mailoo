import { formatCheckResult } from '../test-support/scheduler-home.js';

describe('scheduler check output', () => {
  const quiet = { sent: 0, failed: 0, deferred: 0, errors: [] };

  it('should say nothing was due when a check sends, fails and holds back nothing', () => {
    expect(formatCheckResult(quiet)).toEqual(['No overdue scheduled emails.']);
  });

  it('should report emails the rate limit held back instead of saying nothing was due', () => {
    expect(formatCheckResult({ ...quiet, deferred: 2 })).toEqual([
      '⏳ Held back by the rate limit: 2 (retried on the next check)',
    ]);
  });

  it('should report failed sends with their errors', () => {
    expect(formatCheckResult({ ...quiet, failed: 1, errors: ['x.json: 550'] })).toEqual([
      '❌ Failed: 1',
      '   x.json: 550',
    ]);
  });

  it('should print the error of a delivered email whose record was not updated', () => {
    const error = 'x.json: sent, but the queue record was not updated: EACCES';
    expect(formatCheckResult({ ...quiet, sent: 1, errors: [error] })).toEqual([
      '✅ Sent 1 scheduled email(s)',
      `   ${error}`,
    ]);
  });
});
