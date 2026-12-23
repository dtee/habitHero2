/**
 * Scheduled account sync tests using injected dependencies (no DB/browser).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  ACCOUNT_SYNC_CRON,
  runScheduledAccountSync,
  type SyncAccountRow,
} from './scheduler.js';

const accounts: SyncAccountRow[] = [
  { id: 'acc-keybr', user_id: 'user-1', provider: 'keybr' },
  { id: 'acc-khan', user_id: 'user-2', provider: 'khan_academy' },
  { id: 'acc-chess', user_id: 'user-3', provider: 'chess_com' },
];

describe('Scheduled account sync', () => {
  it('syncs active supported accounts, skips unsupported providers, and isolates failures', async () => {
    const calls: Array<{ userId: string; accountId: string }> = [];
    const logs: string[] = [];
    const summary = await runScheduledAccountSync({
      accounts,
      supportedProviders: new Set(['keybr', 'khan_academy']),
      async runAccountSync(userId, accountId) {
        calls.push({ userId, accountId });
        if (accountId === 'acc-khan') {
          return {
            status: 'FAILED',
            creditsAwarded: 0,
            accounts: [{ status: 'error', error: 'Khan Academy session expired' }],
          };
        }
        return {
          status: 'SUCCESS',
          creditsAwarded: 10,
          accounts: [{ status: 'ok' }],
        };
      },
      log: (line) => logs.push(line),
    });

    assert.deepStrictEqual(calls, [
      { userId: 'user-1', accountId: 'acc-keybr' },
      { userId: 'user-2', accountId: 'acc-khan' },
    ]);
    assert.deepStrictEqual(summary, { attempted: 2, ok: 1, failed: 1, skipped: 1 });
    assert.ok(logs.some((l) => l.includes('session expired')));
    assert.ok(logs.some((l) => l.includes('1 ok, 1 failed, 1 skipped')));
  });

  it('counts a thrown sync error as failed and keeps going', async () => {
    const calls: string[] = [];
    const summary = await runScheduledAccountSync({
      accounts: [
        { id: 'acc-bad', user_id: 'user-1', provider: 'keybr' },
        { id: 'acc-good', user_id: 'user-2', provider: 'keybr' },
      ],
      supportedProviders: new Set(['keybr']),
      async runAccountSync(_userId, accountId) {
        calls.push(accountId);
        if (accountId === 'acc-bad') throw new Error('browser unavailable');
        return { status: 'SUCCESS', creditsAwarded: 4, accounts: [{ status: 'ok' }] };
      },
      log: () => {},
    });

    assert.deepStrictEqual(calls, ['acc-bad', 'acc-good']);
    assert.deepStrictEqual(summary, { attempted: 2, ok: 1, failed: 1, skipped: 0 });
  });

  it('uses a cron expression that fires at 07:00, 09:00 ... 23:00', () => {
    assert.strictEqual(ACCOUNT_SYNC_CRON, '0 7,9,11,13,15,17,19,21,23 * * *');
    const [minute, hours] = ACCOUNT_SYNC_CRON.split(' ');
    assert.strictEqual(minute, '0');
    assert.deepStrictEqual(hours.split(',').map(Number), [7, 9, 11, 13, 15, 17, 19, 21, 23]);
  });
});
