/**
 * Runner loop tests using in-memory dependencies and fake adapters.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { runAutoCheck, type RunnerAccountRow, type RunnerDeps } from './runner.js';
import type {
  AccountCheckContext,
  ProviderAdapter,
  WatermarkState,
  WorkTypeConfig,
} from './types.js';

const WORK_TYPES: WorkTypeConfig[] = [
  {
    id: 'wt-keybr',
    name: 'Keybr',
    automation_key: 'keybr',
    credit_per_unit: 2,
    daily_cap_units: '10',
    auto_approve: false,
    verification_mode: 'AUTO',
  },
  {
    id: 'wt-khan',
    name: 'Khan Fractions',
    automation_key: 'khan_fractions',
    credit_per_unit: 2,
    daily_cap_units: '8',
    auto_approve: false,
    verification_mode: 'AUTO',
  },
];

const account = (id: string, provider: string, identifier: string): RunnerAccountRow => ({
  id,
  user_id: 'user-1',
  provider,
  label: `${provider} ${id}`,
  identifier,
  secret_encrypted: null,
});

function makeKeybrAdapter(
  behavior: (ctx: AccountCheckContext) => number | Promise<number>,
  calls: string[] = []
): ProviderAdapter {
  return {
    provider: 'keybr',
    label: 'Keybr',
    supportsWorkType: (key) => key === 'keybr',
    async checkAccount(ctx) {
      calls.push(ctx.account.id);
      const units = await behavior(ctx);
      return {
        items: [
          {
            workTypeId: 'wt-keybr',
            units,
            evidence: {},
            nextWatermark: { lastSyncedAt: new Date(), lastCounter: units, syncedDay: '2026-12-21' },
          },
        ],
      };
    },
  };
}

function makeDeps(input: {
  accounts: RunnerAccountRow[];
  adapters: ProviderAdapter[];
  submissions?: Array<{ accountId: string; workTypeId: string; units: number; credits: number }>;
  watermarks?: Map<string, WatermarkState>;
  triggers?: string[];
}): RunnerDeps {
  const submissions = input.submissions ?? [];
  const watermarks = input.watermarks ?? new Map<string, WatermarkState>();
  const finished: Array<{ status: string; error: string | null }> = [];
  return {
    adapters: input.adapters,
    getWorkTypes: async () => WORK_TYPES,
    getAccounts: async () => input.accounts,
    getWatermark: async (workTypeId, accountId) => watermarks.get(`${workTypeId}:${accountId}`) ?? null,
    upsertWatermark: async (workTypeId, accountId, watermark) => {
      watermarks.set(`${workTypeId}:${accountId}`, watermark);
    },
    insertSubmission: async (sub) => {
      submissions.push(sub);
    },
    computeCredits: async (workTypeId, _userId, units) => {
      const wt = WORK_TYPES.find((w) => w.id === workTypeId)!;
      const cap = wt.daily_cap_units ? Number(wt.daily_cap_units) : null;
      const used = submissions
        .filter((s) => s.workTypeId === workTypeId)
        .reduce((sum, s) => sum + s.units, 0);
      const allowed = cap === null ? units : Math.min(units, Math.max(0, cap - used));
      return { credits: Math.round(allowed * wt.credit_per_unit), capped: allowed < units };
    },
    createRun: async (_userId, trigger) => {
      input.triggers?.push(trigger);
      return 'run-1';
    },
    finishRun: async (_runId, status, _summary, _credits, error) => {
      finished.push({ status, error });
    },
    updateAccountSecret: async () => {},
    encrypt: (plain) => plain,
    decrypt: (stored) => stored,
    getTimezone: async () => 'America/Los_Angeles',
  };
}

describe('Multi-account automation loop', () => {
  it('checks every account of the user independently and shares the daily cap', async () => {
    const calls: string[] = [];
    const submissions: Array<{ accountId: string; workTypeId: string; units: number; credits: number }> = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1'), account('acc-2', 'keybr', 'https://keybr/2')],
      adapters: [makeKeybrAdapter(() => 6, calls)],
      submissions,
    });

    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.deepStrictEqual(calls, ['acc-1', 'acc-2']);
    assert.strictEqual(result.status, 'SUCCESS');
    // cap is 10 units: acc-1 gets 6, acc-2 is clamped to 4 (2 credits/unit -> 12 + 8)
    assert.strictEqual(result.creditsAwarded, 20);
    assert.deepStrictEqual(
      result.accounts.map((a) => ({ id: a.accountId, status: a.status, credits: a.credits })),
      [
        { id: 'acc-1', status: 'ok', credits: 12 },
        { id: 'acc-2', status: 'ok', credits: 8 },
      ]
    );
    assert.strictEqual(submissions.length, 2);
  });

  it('isolates one failing account and still checks the rest', async () => {
    const keybr = makeKeybrAdapter(() => 5);
    const brokenKhan: ProviderAdapter = {
      provider: 'khan_academy',
      label: 'Khan Academy',
      supportsWorkType: (key) => key.startsWith('khan_'),
      async checkAccount() {
        throw new Error('Khan Academy session expired for School Khan');
      },
    };
    const deps = makeDeps({
      accounts: [
        account('acc-k', 'keybr', 'https://keybr/1'),
        account('acc-h', 'khan_academy', 'school_khan'),
      ],
      adapters: [keybr, brokenKhan],
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.status, 'PARTIAL');
    assert.strictEqual(result.accounts.length, 2);
    assert.strictEqual(result.accounts[0].status, 'ok');
    assert.strictEqual(result.accounts[1].status, 'error');
    assert.match(result.accounts[1].error ?? '', /session expired/);
  });

  it('records skipped notes for unknown providers and missing provider accounts', async () => {
    const unusedKhanAdapter: ProviderAdapter = {
      provider: 'khan_academy',
      label: 'Khan Academy',
      supportsWorkType: (key) => key.startsWith('khan_'),
      async checkAccount() {
        throw new Error('should not be called without a linked account');
      },
    };
    const deps = makeDeps({
      accounts: [account('acc-k', 'keybr', 'https://keybr/1'), account('acc-x', 'chess_com', 'someone')],
      adapters: [makeKeybrAdapter(() => 1), unusedKhanAdapter],
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.status, 'SUCCESS');
    assert.ok(result.accounts.some((a) => a.provider === 'chess_com' && a.status === 'skipped'));
    assert.ok(
      result.accounts.some(
        (a) => a.provider === 'khan_academy' && a.status === 'skipped' && /No Khan Academy account linked/.test(a.note ?? '')
      )
    );
  });

  it('fails clearly when the user has no active accounts', async () => {
    const deps = makeDeps({ accounts: [], adapters: [makeKeybrAdapter(() => 1)] });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.status, 'FAILED');
    assert.match(result.error ?? '', /No linked accounts/);
  });

  it('runs only the requested account and records the ACCOUNT_SYNC trigger', async () => {
    const calls: string[] = [];
    const triggers: string[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1'), account('acc-2', 'keybr', 'https://keybr/2')],
      adapters: [makeKeybrAdapter(() => 3, calls)],
      triggers,
    });
    const result = await runAutoCheck('user-1', 'ACCOUNT_SYNC', deps, { accountId: 'acc-2' });
    assert.deepStrictEqual(calls, ['acc-2']);
    assert.deepStrictEqual(triggers, ['ACCOUNT_SYNC']);
    assert.strictEqual(result.accounts.length, 1);
    assert.strictEqual(result.accounts[0].accountId, 'acc-2');
    // No "provider has no linked account" noise for a single-account sync.
    assert.ok(result.accounts.every((a) => a.accountId === 'acc-2'));
  });

  it('fails clearly when the requested account is not this user\'s active account', async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [makeKeybrAdapter(() => 3, calls)],
    });
    const result = await runAutoCheck('user-1', 'ACCOUNT_SYNC', deps, { accountId: 'someone-else' });
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(result.status, 'FAILED');
    assert.match(result.error ?? '', /Account not found or inactive/);
  });

  it('surfaces collected site attributes and per-work detail in the summary', async () => {
    const attrAdapter: ProviderAdapter = {
      provider: 'keybr',
      label: 'Keybr',
      supportsWorkType: (key) => key === 'keybr',
      async checkAccount() {
        return {
          attributes: { 'time today': '1:02:03', lessons: 12 },
          items: [
            {
              workTypeId: 'wt-keybr',
              units: 5,
              evidence: {},
              attributes: { 'time today': '1:02:03', lessons: 12, 'minutes earned': 5 },
              nextWatermark: { lastSyncedAt: new Date(), lastCounter: 300, syncedDay: '2026-12-21' },
            },
          ],
        };
      },
    };
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [attrAdapter],
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.accounts[0].status, 'ok');
    assert.deepStrictEqual(result.accounts[0].attributes, { 'time today': '1:02:03', lessons: 12 });
    assert.deepStrictEqual(result.accounts[0].work, [
      {
        name: 'Keybr',
        units: 5,
        credits: 10,
        attributes: { 'time today': '1:02:03', lessons: 12, 'minutes earned': 5 },
      },
    ]);
  });

  it('marks bonus submissions in evidence and work attributes', async () => {
    const bonusAdapter: ProviderAdapter = {
      provider: 'keybr',
      label: 'Keybr',
      supportsWorkType: (key) => key === 'keybr',
      async checkAccount() {
        return {
          items: [
            {
              workTypeId: 'wt-keybr',
              units: 4,
              evidence: { lessons: 2 },
              nextWatermark: { lastSyncedAt: new Date(), lastCounter: 240, syncedDay: '2026-12-21' },
            },
          ],
        };
      },
    };
    const submissions: Array<{ evidence: Record<string, unknown>; units: number; credits: number }> = [];
    const deps = {
      ...makeDeps({ accounts: [account('acc-1', 'keybr', 'https://keybr/1')], adapters: [bonusAdapter] }),
      computeCredits: async (_workTypeId, _userId, units) => ({
        credits: units * 2 * 2, // bonus 2×
        capped: false,
        bonusApplied: true,
        bonusMultiplier: 2,
      }),
      insertSubmission: async (sub) => {
        submissions.push(sub);
      },
    } as RunnerDeps;
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.creditsAwarded, 16);
    assert.strictEqual(submissions.length, 1);
    assert.strictEqual(submissions[0].evidence.bonus_applied, true);
    assert.strictEqual(submissions[0].evidence.bonus_multiplier, 2);
    assert.strictEqual(submissions[0].credits, 16);
    assert.deepStrictEqual(result.accounts[0].work, [
      {
        name: 'Keybr',
        units: 4,
        credits: 16,
        attributes: { bonus: 'early-bird bonus 2× applied' },
      },
    ]);
  });

  it('leaves submissions untouched when no bonus applies', async () => {
    const plainAdapter: ProviderAdapter = {
      provider: 'keybr',
      label: 'Keybr',
      supportsWorkType: (key) => key === 'keybr',
      async checkAccount() {
        return {
          items: [
            {
              workTypeId: 'wt-keybr',
              units: 4,
              evidence: { lessons: 2 },
              nextWatermark: { lastSyncedAt: new Date(), lastCounter: 240, syncedDay: '2026-12-21' },
            },
          ],
        };
      },
    };
    const submissions: Array<{ evidence: Record<string, unknown> }> = [];
    const deps = {
      ...makeDeps({ accounts: [account('acc-1', 'keybr', 'https://keybr/1')], adapters: [plainAdapter] }),
      computeCredits: async (_workTypeId, _userId, units) => ({ credits: units * 2, capped: false }),
      insertSubmission: async (sub) => {
        submissions.push(sub);
      },
    } as RunnerDeps;
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.creditsAwarded, 8);
    assert.strictEqual(submissions[0].evidence.bonus_applied, undefined);
    assert.strictEqual(result.accounts[0].work?.[0]?.attributes?.bonus, undefined);
  });
});
