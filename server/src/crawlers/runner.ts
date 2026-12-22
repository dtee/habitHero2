/**
 * Auto-check runner — loops over every active linked account of a user and
 * runs the matching provider adapter for each one.
 *
 * Per account/work type:
 *   1. Read that account's provider_watermarks row
 *   2. Adapter fetches the account's current provider state and computes a delta
 *   3. Credits = delta × credit_per_unit, clamped by the user's remaining daily cap
 *   4. Insert work_submissions (source=AUTO_SCRIPT, user_account_id, status per auto_approve)
 *   5. Advance the account's watermark; write automation_runs summary
 *
 * Failures are isolated per account so one expired session or bad link never
 * blocks the user's other accounts.
 */
import { query, one, many } from '../db/pool.js';
import { appendLedger, computeCredits } from '../services/credit.js';
import { getSettings, encryptSecret, decryptSecret } from '../services/settings.js';
import { normalizeDateOnly } from './util.js';
import type {
  AccountCheckContext,
  ProviderAdapter,
  WatermarkState,
  WorkTypeConfig,
} from './types.js';
import { providerAdapters } from './registry.js';

export type RunTrigger = 'KID_BUTTON' | 'SCHEDULE' | 'ACCOUNT_SYNC';

export interface RunnerAccountRow {
  id: string;
  user_id: string;
  provider: string;
  label: string | null;
  identifier: string;
  secret_encrypted: string | null;
}

export interface AccountSummary {
  accountId: string | null;
  provider: string;
  label: string | null;
  identifier: string | null;
  status: 'ok' | 'error' | 'skipped';
  credits: number;
  units: number;
  /** Site attributes collected for the account today (time, lessons, games...). */
  attributes?: Record<string, string | number>;
  /** Per-work-type detail for work awarded in this run. */
  work?: Array<{
    name: string;
    units: number;
    credits: number;
    attributes: Record<string, string | number>;
  }>;
  error?: string;
  note?: string;
}

export interface RunResult {
  runId: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  creditsAwarded: number;
  accounts: AccountSummary[];
  error?: string;
}

export interface RunnerDeps {
  adapters: ProviderAdapter[];
  getWorkTypes(): Promise<WorkTypeConfig[]>;
  getAccounts(userId: string): Promise<RunnerAccountRow[]>;
  getWatermark(workTypeId: string, accountId: string): Promise<WatermarkState | null>;
  upsertWatermark(workTypeId: string, accountId: string, watermark: WatermarkState): Promise<void>;
  insertSubmission(input: {
    workTypeId: string;
    userId: string;
    accountId: string;
    units: number;
    credits: number;
    autoApprove: boolean;
    evidence: Record<string, unknown>;
  }): Promise<void>;
  computeCredits(
    workTypeId: string,
    userId: string,
    units: number
  ): Promise<{ credits: number; capped: boolean; bonusApplied?: boolean; bonusMultiplier?: number }>;
  createRun(userId: string, trigger: RunTrigger): Promise<string>;
  finishRun(
    runId: string,
    status: RunResult['status'],
    summary: { accounts: AccountSummary[] },
    creditsAwarded: number,
    error: string | null
  ): Promise<void>;
  updateAccountSecret(accountId: string, encrypted: string): Promise<void>;
  encrypt(plain: string): string;
  decrypt(stored: string): string;
  getTimezone(): Promise<string>;
}

export interface RunOptions {
  /** When set, only this account (owned by userId) is checked. */
  accountId?: string;
}

/**
 * In-process per-account mutex: concurrent runs for the same account (for
 * example a manual Sync and the scheduled job) serialize so they cannot both
 * read the same watermark and award the same delta twice.
 */
const accountLocks = new Map<string, Promise<unknown>>();

async function withAccountLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = accountLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  accountLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountLocks.get(key) === tail) accountLocks.delete(key);
  }
}

export async function runAutoCheck(
  userId: string,
  trigger: RunTrigger,
  deps: RunnerDeps = defaultRunnerDeps,
  options: RunOptions = {}
): Promise<RunResult> {
  const runId = await deps.createRun(userId, trigger);
  const timezone = await deps.getTimezone();
  const workTypes = (await deps.getWorkTypes()).filter((w) => w.automation_key);
  const allAccounts = await deps.getAccounts(userId);
  const accounts = options.accountId
    ? allAccounts.filter((a) => a.id === options.accountId)
    : allAccounts;

  const summaries: AccountSummary[] = [];
  let totalCredits = 0;

  if (options.accountId && accounts.length === 0) {
    const runError = 'Account not found or inactive for this user';
    await deps.finishRun(runId, 'FAILED', { accounts: [] }, 0, runError);
    return { runId, status: 'FAILED', creditsAwarded: 0, accounts: [], error: runError };
  }

  // Providers that have active automated work types but no linked account.
  const neededProviders = new Map<string, { adapter: ProviderAdapter; workTypes: WorkTypeConfig[] }>();
  for (const wt of workTypes) {
    const adapter = deps.adapters.find((a) => a.supportsWorkType(wt.automation_key));
    if (!adapter) continue;
    const existing = neededProviders.get(adapter.provider);
    if (existing) existing.workTypes.push(wt);
    else neededProviders.set(adapter.provider, { adapter, workTypes: [wt] });
  }

  for (const account of accounts) {
    const adapter = deps.adapters.find((a) => a.provider === account.provider);
    if (!adapter) {
      summaries.push({
        accountId: account.id,
        provider: account.provider,
        label: account.label,
        identifier: account.identifier,
        status: 'skipped',
        credits: 0,
        units: 0,
        note: `No automated checker for provider ${account.provider}`,
      });
      continue;
    }

    const matchingWorkTypes = workTypes.filter((w) => adapter.supportsWorkType(w.automation_key));
    if (!matchingWorkTypes.length) {
      summaries.push({
        accountId: account.id,
        provider: account.provider,
        label: account.label,
        identifier: account.identifier,
        status: 'skipped',
        credits: 0,
        units: 0,
        note: `No automated work type configured for ${account.provider}`,
      });
      continue;
    }

    const summary = await withAccountLock(account.id, async (): Promise<AccountSummary> => {
      try {
        const secret = account.secret_encrypted ? deps.decrypt(account.secret_encrypted) : null;
        const watermarks = new Map<string, WatermarkState | null>();
        for (const wt of matchingWorkTypes) {
          watermarks.set(wt.id, await deps.getWatermark(wt.id, account.id));
        }

        const context: AccountCheckContext = {
          account: {
            id: account.id,
            userId: account.user_id,
            provider: account.provider,
            label: account.label,
            identifier: account.identifier,
            secret,
          },
          workTypes: matchingWorkTypes,
          timezone,
          watermarks,
        };

        const result = await adapter.checkAccount(context);
        let accountCredits = 0;
        let accountUnits = 0;
        const work: NonNullable<AccountSummary['work']> = [];

        for (const item of result.items) {
          if (item.units <= 0) continue;
          const wt = matchingWorkTypes.find((w) => w.id === item.workTypeId);
          if (!wt) continue;

          const computed = await deps.computeCredits(wt.id, userId, item.units);
          const bonusApplied = computed.bonusApplied ?? false;
          const bonusMultiplier = computed.bonusMultiplier ?? 1;
          await deps.insertSubmission({
            workTypeId: wt.id,
            userId,
            accountId: account.id,
            units: item.units,
            credits: computed.credits,
            autoApprove: wt.auto_approve,
            evidence: {
              provider: account.provider,
              accountId: account.id,
              accountLabel: account.label,
              accountIdentifier: account.identifier,
              ...item.evidence,
              ...(bonusApplied
                ? { bonus_applied: true, bonus_multiplier: bonusMultiplier }
                : {}),
            },
          });
          await deps.upsertWatermark(wt.id, account.id, item.nextWatermark);

          accountCredits += computed.credits;
          accountUnits += item.units;
          work.push({
            name: wt.name,
            units: item.units,
            credits: computed.credits,
            attributes: {
              ...(item.attributes ?? {}),
              ...(bonusApplied ? { bonus: `early-bird bonus ${bonusMultiplier}× applied` } : {}),
            },
          });
        }

        if (result.refreshedSecret) {
          await deps.updateAccountSecret(account.id, deps.encrypt(result.refreshedSecret));
        }

        return {
          accountId: account.id,
          provider: account.provider,
          label: account.label,
          identifier: account.identifier,
          status: 'ok',
          credits: accountCredits,
          units: accountUnits,
          ...(result.attributes ? { attributes: result.attributes } : {}),
          ...(work.length ? { work } : {}),
        };
      } catch (err) {
        return {
          accountId: account.id,
          provider: account.provider,
          label: account.label,
          identifier: account.identifier,
          status: 'error',
          credits: 0,
          units: 0,
          error: (err as Error)?.message || 'Account check failed',
        };
      }
    });

    totalCredits += summary.credits;
    summaries.push(summary);
  }

  // Report providers that have configured work types but no linked account.
  if (!options.accountId) {
    for (const [provider, entry] of neededProviders) {
      if (accounts.some((a) => a.provider === provider)) continue;
      summaries.push({
        accountId: null,
        provider,
        label: entry.adapter.label,
        identifier: null,
        status: 'skipped',
        credits: 0,
        units: 0,
        note: `No ${entry.adapter.label} account linked for this user`,
      });
    }
  }

  const attempted = summaries.filter((s) => s.status !== 'skipped');
  const okCount = attempted.filter((s) => s.status === 'ok').length;
  const errorCount = attempted.filter((s) => s.status === 'error').length;

  let status: RunResult['status'];
  let runError: string | null = null;
  if (accounts.length === 0) {
    status = 'FAILED';
    runError = 'No linked accounts configured for this user';
  } else if (errorCount > 0) {
    status = okCount > 0 ? 'PARTIAL' : 'FAILED';
  } else {
    status = 'SUCCESS';
  }

  await deps.finishRun(runId, status, { accounts: summaries }, totalCredits, runError);

  return {
    runId,
    status,
    creditsAwarded: totalCredits,
    accounts: summaries,
    ...(runError ? { error: runError } : {}),
  };
}

async function defaultInsertSubmission(input: {
  workTypeId: string;
  userId: string;
  accountId: string;
  units: number;
  credits: number;
  autoApprove: boolean;
  evidence: Record<string, unknown>;
}): Promise<void> {
  const status = input.autoApprove ? 'APPROVED' : 'PENDING';
  const bonusApplied = input.evidence.bonus_applied === true;
  const bonusMultiplier = typeof input.evidence.bonus_multiplier === 'number' ? input.evidence.bonus_multiplier : 1;
  const sub = await query<{ id: string }>(
    `INSERT INTO work_submissions
       (user_id, user_account_id, work_type_id, units_claimed, credits_calculated, source, status, evidence_json)
     VALUES ($1, $2, $3, $4, $5, 'AUTO_SCRIPT', $6, $7)
     RETURNING id`,
    [
      input.userId,
      input.accountId,
      input.workTypeId,
      input.units,
      input.credits,
      status,
      JSON.stringify(input.evidence),
    ]
  );
  if (input.autoApprove) {
    await appendLedger({
      userId: input.userId,
      delta: input.credits,
      reason:
        bonusApplied
          ? `Auto-approved: work type ${input.workTypeId} (bonus ${bonusMultiplier}×)`
          : `Auto-approved: work type ${input.workTypeId}`,
      submissionId: sub.rows[0].id,
    });
  }
}

export const defaultRunnerDeps: RunnerDeps = {
  adapters: providerAdapters,
  async getWorkTypes(): Promise<WorkTypeConfig[]> {
    return many<WorkTypeConfig>(
      `SELECT id, name, automation_key, credit_per_unit, daily_cap_units, auto_approve, verification_mode
       FROM work_types
       WHERE is_active = true AND automation_key IS NOT NULL
       ORDER BY automation_key`
    );
  },
  async getAccounts(userId: string): Promise<RunnerAccountRow[]> {
    return many<RunnerAccountRow>(
      `SELECT id, user_id, provider, label, identifier, secret_encrypted
       FROM user_accounts
       WHERE user_id = $1 AND is_active = true
       ORDER BY provider, created_at`,
      [userId]
    );
  },
  async getWatermark(workTypeId: string, accountId: string): Promise<WatermarkState | null> {
    const row = await one<{ last_synced_at: Date; last_counter: string | number; synced_day: string | Date }>(
      `SELECT last_synced_at, last_counter, synced_day
       FROM provider_watermarks
       WHERE work_type_id = $1 AND user_account_id = $2`,
      [workTypeId, accountId]
    );
    if (!row) return null;
    return {
      lastSyncedAt: new Date(row.last_synced_at),
      lastCounter: Number(row.last_counter),
      syncedDay: normalizeDateOnly(row.synced_day),
    };
  },
  async upsertWatermark(workTypeId: string, accountId: string, watermark: WatermarkState): Promise<void> {
    await query(
      `INSERT INTO provider_watermarks
         (work_type_id, user_account_id, last_synced_at, last_counter, synced_day, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (work_type_id, user_account_id) DO UPDATE SET
         last_synced_at = EXCLUDED.last_synced_at,
         last_counter = EXCLUDED.last_counter,
         synced_day = EXCLUDED.synced_day,
         updated_at = now()`,
      [workTypeId, accountId, watermark.lastSyncedAt, watermark.lastCounter, watermark.syncedDay]
    );
  },
  insertSubmission: defaultInsertSubmission,
  async computeCredits(
    workTypeId: string,
    userId: string,
    units: number,
    now?: Date
  ): Promise<{ credits: number; capped: boolean; bonusApplied?: boolean; bonusMultiplier?: number }> {
    const settings = await getSettings();
    return computeCredits(workTypeId, userId, units, now, settings.timezone);
  },
  async createRun(userId: string, trigger: RunTrigger): Promise<string> {
    const res = await query<{ id: string }>(
      `INSERT INTO automation_runs (trigger, status, user_id) VALUES ($1, 'RUNNING', $2) RETURNING id`,
      [trigger, userId]
    );
    return res.rows[0].id;
  },
  async finishRun(runId, status, summary, creditsAwarded, error): Promise<void> {
    await query(
      `UPDATE automation_runs
       SET finished_at = now(), status = $1, summary_json = $2, credits_awarded = $3, error = $4
       WHERE id = $5`,
      [status, JSON.stringify(summary), creditsAwarded, error, runId]
    );
  },
  async updateAccountSecret(accountId: string, encrypted: string): Promise<void> {
    await query(
      `UPDATE user_accounts SET secret_encrypted = $1, updated_at = now() WHERE id = $2`,
      [encrypted, accountId]
    );
  },
  encrypt: encryptSecret,
  decrypt: decryptSecret,
  async getTimezone(): Promise<string> {
    return (await getSettings()).timezone;
  },
};
