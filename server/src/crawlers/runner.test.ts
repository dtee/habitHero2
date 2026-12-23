/**
 * Runner loop tests using in-memory dependencies and fake adapters.
 * Covers multi-account caps, soft_review routing, zero-credit auto items,
 * durable dedupe and failure isolation (specs/spec.md §7.2, §7.4).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { runAutoCheck, buildIngestionKey, type IngestInput, type RunnerAccountRow, type RunnerDeps } from './runner.js';
import { evaluateCap } from '../services/credit.js';
import type {
  AccountCheckContext,
  ProviderAdapter,
  WatermarkState,
  WorkTypeConfig,
  WorkTypeObservation,
} from './types.js';

const WORK_TYPES: WorkTypeConfig[] = [
  {
    id: 'wt-keybr',
    name: 'Keybr',
    automation_key: 'keybr',
    credit_per_unit: 2,
    daily_cap_units: '10',
    cap_mode: 'hard_cap',
    auto_approve: true,
    verification_mode: 'AUTO',
  },
  {
    id: 'wt-khan',
    name: 'Khan Fractions',
    automation_key: 'khan_fractions',
    credit_per_unit: 2,
    daily_cap_units: '8',
    cap_mode: 'hard_cap',
    auto_approve: false,
    verification_mode: 'AUTO',
  },
  {
    id: 'wt-soft',
    name: 'Soft Review',
    automation_key: 'keybr',
    credit_per_unit: 2,
    daily_cap_units: '5',
    cap_mode: 'soft_review',
    auto_approve: true,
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
  calls: string[] = [],
  workTypeId = 'wt-keybr',
  evidence: Record<string, unknown> = {}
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
            workTypeId,
            units,
            evidence: { ...evidence },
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
  workTypes?: WorkTypeConfig[];
  onIngest?: (input: IngestInput, inserted: boolean) => void;
  onSaveWatermark?: (workTypeId: string, accountId: string, watermark: WatermarkState) => void;
  computeCreditsOverride?: RunnerDeps['computeCredits'];
}): RunnerDeps {
  const workTypes = input.workTypes ?? WORK_TYPES;
  const seen = new Set<string>();
  const submissions: Array<{
    workTypeId: string;
    status: 'PENDING' | 'APPROVED';
    units: number;
    creditsAwarded: number | null;
  }> = [];
  const watermarks = new Map<string, WatermarkState>();
  const finished: Array<{ status: string; error: string | null }> = [];
  return {
    adapters: input.adapters,
    getWorkTypes: async () => workTypes,
    getAccounts: async () => input.accounts,
    getWatermark: async (workTypeId, accountId) =>
      watermarks.get(`${workTypeId}:${accountId}`) ?? null,
    ingestSubmission: async (sub) => {
      const key = `${sub.accountId}:${sub.workTypeId}:${sub.provider}:${sub.identityKey}`;
      if (seen.has(key)) {
        input.onIngest?.(sub, false);
        return { inserted: false };
      }
      seen.add(key);
      submissions.push({
        workTypeId: sub.workTypeId,
        status: sub.status,
        units: sub.units,
        creditsAwarded: sub.creditsAwarded,
      });
      watermarks.set(`${sub.workTypeId}:${sub.accountId}`, sub.nextWatermark);
      input.onIngest?.(sub, true);
      return { inserted: true, submissionId: `sub-${submissions.length}` };
    },
    saveWatermark: async (workTypeId, accountId, watermark) => {
      watermarks.set(`${workTypeId}:${accountId}`, watermark);
      input.onSaveWatermark?.(workTypeId, accountId, watermark);
    },
    computeCredits:
      input.computeCreditsOverride ??
      (async (workTypeId, _userId, units) => {
        const wt = workTypes.find((w) => w.id === workTypeId)!;
        const used = submissions
          .filter(
            (s) =>
              s.workTypeId === workTypeId &&
              !(s.status === 'APPROVED' && s.creditsAwarded === 0)
          )
          .reduce((sum, s) => sum + s.units, 0);
        return evaluateCap({
          capMode: (wt.cap_mode as 'hard_cap' | 'uncapped' | 'soft_review') ?? 'hard_cap',
          dailyCapUnits: wt.daily_cap_units ? Number(wt.daily_cap_units) : null,
          creditPerUnit: wt.credit_per_unit,
          claimedUnits: units,
          usedToday: used,
        });
      }),
    createRun: async () => 'run-1',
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
  it('shares the hard cap across accounts and records over-limit activity as zero-credit', async () => {
    const calls: string[] = [];
    const ingested: IngestInput[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1'), account('acc-2', 'keybr', 'https://keybr/2')],
      adapters: [makeKeybrAdapter(() => 6, calls)],
      onIngest: (sub) => ingested.push(sub),
    });

    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.deepStrictEqual(calls, ['acc-1', 'acc-2']);
    assert.strictEqual(result.status, 'SUCCESS');
    // cap is 10 units: acc-1 gets 6 (12 credits); acc-2's 6 exceed remaining
    // 4 and become a zero-credit informational item (no clamping, no ledger).
    assert.strictEqual(result.creditsAwarded, 12);
    assert.strictEqual(result.newItems, 2);
    assert.strictEqual(result.creditedItems, 1);
    assert.strictEqual(result.zeroCreditItems, 1);
    assert.deepStrictEqual(
      result.accounts.map((a) => ({ id: a.accountId, status: a.status, credits: a.credits })),
      [
        { id: 'acc-1', status: 'ok', credits: 12 },
        { id: 'acc-2', status: 'ok', credits: 0 },
      ]
    );
    assert.strictEqual(ingested[1].status, 'APPROVED');
    assert.strictEqual(ingested[1].creditsAwarded, 0);
    assert.strictEqual(ingested[1].creditsCalculated, 12);
    assert.match(
      String((ingested[1].evidence as Record<string, unknown>).zero_credit_reason ?? ''),
      /Daily limit reached/
    );
  });

  it('routes soft_review over-threshold auto items to Pending even when auto_approve is true', async () => {
    const ingested: IngestInput[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [makeKeybrAdapter(() => 6, [], 'wt-soft')],
      workTypes: [WORK_TYPES[2]],
      onIngest: (sub) => ingested.push(sub),
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.creditsAwarded, 0);
    assert.strictEqual(result.reviewItems, 1);
    assert.strictEqual(ingested.length, 1);
    assert.strictEqual(ingested[0].status, 'PENDING');
    assert.strictEqual(ingested[0].reviewFlag, true);
    assert.strictEqual(ingested[0].creditsAwarded, null);
    assert.strictEqual(ingested[0].creditsCalculated, 12);
  });

  it('does not recreate an item with the same durable identity (dedupe no-op)', async () => {
    const ingested: IngestInput[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [makeKeybrAdapter(() => 4, [], 'wt-keybr', { sessions: [{ id: 'evt-1' }] })],
      onIngest: (sub) => ingested.push(sub),
    });
    const first = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    const second = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(first.newItems, 1);
    assert.strictEqual(second.newItems, 0);
    assert.strictEqual(second.creditsAwarded, 0);
    assert.strictEqual(ingested.length, 2);
    // duplicate attempt has inserted=false; only one counts
    assert.strictEqual(ingested[1].identityKey, 'events:evt-1');
  });

  it('keeps review-first auto items Pending and does not count them as awarded', async () => {
    const deps = makeDeps({
      accounts: [account('acc-h', 'khan_academy', 'school')],
      adapters: [
        {
          provider: 'khan_academy',
          label: 'Khan Academy',
          supportsWorkType: (key) => key.startsWith('khan_'),
          async checkAccount() {
            return {
              items: [
                {
                  workTypeId: 'wt-khan',
                  units: 2,
                  evidence: { sessions: [{ id: 'sess-1' }, { id: 'sess-2' }] },
                  nextWatermark: { lastSyncedAt: new Date(), lastCounter: 0, syncedDay: '2026-12-21' },
                },
              ],
            };
          },
        },
      ],
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.creditsAwarded, 0);
    assert.strictEqual(result.reviewItems, 1);
    assert.strictEqual(result.accounts[0].work?.[0]?.status, 'PENDING');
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
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1'), account('acc-2', 'keybr', 'https://keybr/2')],
      adapters: [makeKeybrAdapter(() => 3, calls)],
    });
    const result = await runAutoCheck('user-1', 'ACCOUNT_SYNC', deps, { accountId: 'acc-2' });
    assert.deepStrictEqual(calls, ['acc-2']);
    assert.strictEqual(result.accounts.length, 1);
    assert.strictEqual(result.accounts[0].accountId, 'acc-2');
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

  it('persists watermark-only updates without creating submissions', async () => {
    const saves: Array<{ workTypeId: string; accountId: string; watermark: WatermarkState }> = [];
    const ingested: IngestInput[] = [];
    const resettingAdapter: ProviderAdapter = {
      provider: 'keybr',
      label: 'Keybr',
      supportsWorkType: (key) => key === 'keybr',
      async checkAccount() {
        return {
          items: [],
          watermarkUpdates: [
            {
              workTypeId: 'wt-keybr',
              watermark: {
                lastSyncedAt: new Date('2026-12-21T18:00:00Z'),
                lastCounter: 900,
                syncedDay: '2026-12-21',
              },
            },
          ],
        };
      },
    };
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [resettingAdapter],
      onIngest: (sub) => ingested.push(sub),
      onSaveWatermark: (workTypeId, accountId, watermark) =>
        saves.push({ workTypeId, accountId, watermark }),
    });

    const result = await runAutoCheck('user-1', 'ACCOUNT_SYNC', deps);
    assert.strictEqual(result.status, 'SUCCESS');
    assert.strictEqual(result.creditsAwarded, 0);
    assert.strictEqual(ingested.length, 0);
    assert.strictEqual(saves.length, 1);
    assert.strictEqual(saves[0].workTypeId, 'wt-keybr');
    assert.strictEqual(saves[0].accountId, 'acc-1');
    assert.strictEqual(saves[0].watermark.lastCounter, 900);
    assert.strictEqual(saves[0].watermark.syncedDay, '2026-12-21');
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
              evidence: { eventId: 'e-1' },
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
    assert.strictEqual(result.accounts[0].work?.[0]?.name, 'Keybr');
    assert.deepStrictEqual(result.accounts[0].work?.[0]?.attributes, {
      'time today': '1:02:03',
      lessons: 12,
      'minutes earned': 5,
    });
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
              evidence: { lessons: 2, eventId: 'bonus-1' },
              nextWatermark: { lastSyncedAt: new Date(), lastCounter: 240, syncedDay: '2026-12-21' },
            },
          ],
        };
      },
    };
    const ingested: IngestInput[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [bonusAdapter],
      onIngest: (sub) => ingested.push(sub),
      computeCreditsOverride: async (_workTypeId, _userId, units) => ({
        credits: units * 2 * 2, // bonus 2×
        fullCredits: units * 2 * 2,
        capMode: 'hard_cap',
        overLimit: false,
        reviewFlag: false,
        bonusApplied: true,
        bonusMultiplier: 2,
      }),
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.creditsAwarded, 16);
    assert.strictEqual(ingested.length, 1);
    assert.strictEqual(ingested[0].evidence.bonus_applied, true);
    assert.strictEqual(ingested[0].evidence.bonus_multiplier, 2);
    assert.strictEqual(ingested[0].creditsAwarded, 16);
    assert.strictEqual(result.accounts[0].work?.[0]?.attributes?.bonus, 'early-bird bonus 2× applied');
  });

  it('leaves bonus fields out when no bonus applies', async () => {
    const plainAdapter = makeKeybrAdapter(() => 4, [], 'wt-keybr', { lessons: 2, eventId: 'plain-1' });
    const ingested: IngestInput[] = [];
    const deps = makeDeps({
      accounts: [account('acc-1', 'keybr', 'https://keybr/1')],
      adapters: [plainAdapter],
      onIngest: (sub) => ingested.push(sub),
    });
    const result = await runAutoCheck('user-1', 'KID_BUTTON', deps);
    assert.strictEqual(result.creditsAwarded, 8);
    assert.strictEqual(ingested[0].evidence.bonus_applied, undefined);
    assert.strictEqual(result.accounts[0].work?.[0]?.attributes?.bonus, undefined);
  });
});

describe('Ingestion identity keys', () => {
  const wm: WatermarkState = { lastSyncedAt: new Date(), lastCounter: 300, syncedDay: '2026-12-21' };
  it('uses stable provider event ids when sessions are present', () => {
    const item: WorkTypeObservation = {
      workTypeId: 'w',
      units: 2,
      evidence: { sessions: [{ id: 'b' }, { id: 'a' }] },
      nextWatermark: wm,
    };
    assert.strictEqual(buildIngestionKey('khan_academy', item), 'events:a,b');
  });
  it('falls back to the consumed watermark for aggregate sources', () => {
    const item: WorkTypeObservation = { workTypeId: 'w', units: 3, evidence: {}, nextWatermark: wm };
    assert.strictEqual(buildIngestionKey('keybr', item), 'watermark:keybr:2026-12-21:300');
  });
  it('includes the consumed-from instant for aggregate deltas so a same-day provider reset cannot collide', () => {
    const item = (consumedFrom: string): WorkTypeObservation => ({
      workTypeId: 'w',
      units: 5,
      evidence: { consumedFrom },
      nextWatermark: wm,
    });
    const first = buildIngestionKey('keybr', item('2026-12-21T18:00:00.000Z'));
    const second = buildIngestionKey('keybr', item('2026-12-21T20:00:00.000Z'));
    assert.notStrictEqual(first, second);
  });
});
