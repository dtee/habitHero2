/**
 * Auto-check runner — loops over every active linked account of a user and
 * runs the matching provider adapter for each one.
 *
 * Per account/work type (specs/spec.md §7.2, §7.4):
 *   1. Read that account's provider_watermarks row
 *   2. Adapter fetches the account's current provider state and computes a delta
 *   3. Evaluate cap mode: hard_cap over-limit -> zero-credit informational item;
 *      soft_review over threshold -> Pending review flag; auto_approve -> awarded
 *   4. Ingest under a durable identity (work_ingestions unique key) together with
 *      the submission, ledger entry and watermark — one transaction, so repeats
 *      and concurrent runs are no-ops and Rejected items never reappear
 *   5. Write automation_runs summary
 *
 * Failures are isolated per account so one expired session or bad link never
 * blocks the user's other accounts.
 */
import { pool, query, one, many } from '../db/pool.js';
import { appendLedgerWithClient, computeCredits, householdDateString } from '../services/credit.js';
import { getSettings, encryptSecret, decryptSecret } from '../services/settings.js';
import { normalizeDateOnly } from './util.js';
import type {
  AccountCheckContext,
  ProviderAdapter,
  WatermarkState,
  WorkTypeConfig,
  WorkTypeObservation,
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
  /** Counts for the user-facing Check my work summary. */
  newItems?: number;
  creditedItems?: number;
  reviewItems?: number;
  zeroCreditItems?: number;
  /** Site attributes collected for the account today (time, lessons, games...). */
  attributes?: Record<string, string | number>;
  /** Per-work-type detail for work awarded in this run. */
  work?: Array<{
    name: string;
    units: number;
    credits: number;
    status?: 'PENDING' | 'APPROVED';
    reviewFlag?: boolean;
    creditsCalculated?: number;
    zeroCreditReason?: string;
    attributes: Record<string, string | number>;
  }>;
  error?: string;
  note?: string;
}

export interface RunResult {
  runId: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  /** Actual credits added to the ledger in this run. */
  creditsAwarded: number;
  accounts: AccountSummary[];
  newItems?: number;
  creditedItems?: number;
  reviewItems?: number;
  zeroCreditItems?: number;
  error?: string;
}

export interface IngestInput {
  workTypeId: string;
  userId: string;
  accountId: string;
  provider: string;
  units: number;
  creditsCalculated: number;
  /** null = not awarded (Pending); 0 allowed for zero-credit informational items. */
  creditsAwarded: number | null;
  status: 'PENDING' | 'APPROVED';
  reviewFlag: boolean;
  workDate: string;
  evidence: Record<string, unknown>;
  identityKey: string;
  nextWatermark: WatermarkState;
}

export interface IngestResult {
  inserted: boolean;
  submissionId?: string;
}

export interface RunnerDeps {
  adapters: ProviderAdapter[];
  getWorkTypes(): Promise<WorkTypeConfig[]>;
  getAccounts(userId: string): Promise<RunnerAccountRow[]>;
  getWatermark(workTypeId: string, accountId: string): Promise<WatermarkState | null>;
  saveWatermark(workTypeId: string, accountId: string, watermark: WatermarkState): Promise<void>;
  ingestSubmission(input: IngestInput): Promise<IngestResult>;
  computeCredits(
    workTypeId: string,
    userId: string,
    units: number,
    options?: { workDate?: string }
  ): Promise<{
    credits: number;
    fullCredits?: number;
    capMode?: string;
    overLimit?: boolean;
    reviewFlag?: boolean;
    bonusApplied?: boolean;
    bonusMultiplier?: number;
  }>;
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
 * read the same watermark and award the same delta twice. Across processes the
 * work_ingestions unique key is the durable guarantee (spec §7.4).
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

/**
 * Build the durable provider-item identity (spec §7.4).
 *  - Event sources: stable provider ids from the evidence (e.g. Khan sessions).
 *  - Aggregate-only sources: the consumed watermark delta (day + counter).
 * Scoped by account, work type and provider at the work_ingestions unique key.
 */
export function buildIngestionKey(provider: string, item: WorkTypeObservation): string {
  const ev = (item.evidence ?? {}) as Record<string, unknown>;
  const sessions = ev.sessions;
  if (Array.isArray(sessions) && sessions.length > 0) {
    const ids = sessions
      .map((s) => (s && typeof s === 'object' ? (s as { id?: unknown }).id : undefined))
      .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
      .map(String)
      .sort();
    if (ids.length > 0) return `events:${ids.join(',')}`;
  }
  for (const field of ['eventId', 'event_id', 'sessionId', 'session_id', 'itemId', 'item_id', 'id']) {
    const value = ev[field];
    if (typeof value === 'string' && value.length > 0) return `event:${value}`;
  }
  // Aggregate providers include the watermark they read so a same-day provider
  // counter reset cannot make two different deltas share the same key.
  const consumedFrom = ev.consumedFrom;
  if (typeof consumedFrom === 'string' && consumedFrom.length > 0) {
    return `watermark:${provider}:${consumedFrom}:${item.nextWatermark.syncedDay}:${item.nextWatermark.lastCounter}`;
  }
  // Aggregate-only provider: a consumed delta is identified by its resulting
  // watermark position for the provider day.
  return `watermark:${provider}:${item.nextWatermark.syncedDay}:${item.nextWatermark.lastCounter}`;
}

export async function runAutoCheck(
  userId: string,
  trigger: RunTrigger,
  deps: RunnerDeps = defaultRunnerDeps,
  options: RunOptions = {}
): Promise<RunResult> {
  const runId = await deps.createRun(userId, trigger);
  const timezone = await deps.getTimezone();
  const now = new Date();
  const workDate = householdDateString(now, timezone);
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
    return { runId, status: 'FAILED', creditsAwarded: 0, accounts: [], newItems: 0, creditedItems: 0, reviewItems: 0, zeroCreditItems: 0, error: runError };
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
          now,
          watermarks,
        };

        const result = await adapter.checkAccount(context);
        let accountCredits = 0;
        let accountUnits = 0;
        let newItems = 0;
        let creditedItems = 0;
        let reviewItems = 0;
        let zeroCreditItems = 0;
        const work: NonNullable<AccountSummary['work']> = [];

        for (const item of result.items) {
          if (item.units <= 0) continue;
          const wt = matchingWorkTypes.find((w) => w.id === item.workTypeId);
          if (!wt) continue;

          const computed = await deps.computeCredits(wt.id, userId, item.units, { workDate });
          const bonusApplied = computed.bonusApplied ?? false;
          const bonusMultiplier = computed.bonusMultiplier ?? 1;
          const fullCredits = computed.fullCredits ?? computed.credits;
          const reviewFlag = computed.reviewFlag ?? false;

          // Routing (spec §7.2):
          //  - hard_cap over remaining -> zero-credit Auto-credited item
          //  - soft_review over threshold -> Pending even if auto_approve
          //  - auto_approve -> approved + ledger; otherwise Pending review
          let status: 'PENDING' | 'APPROVED';
          let creditsAwarded: number | null;
          let zeroCreditReason: string | undefined;
          if (computed.overLimit) {
            status = 'APPROVED';
            creditsAwarded = 0;
            zeroCreditReason = 'Daily limit reached — no credits added';
          } else if (reviewFlag) {
            status = 'PENDING';
            creditsAwarded = null;
          } else if (wt.auto_approve) {
            status = 'APPROVED';
            creditsAwarded = computed.credits;
          } else {
            status = 'PENDING';
            creditsAwarded = null;
          }

          const identityKey = buildIngestionKey(account.provider, item);
          const ingested = await deps.ingestSubmission({
            workTypeId: wt.id,
            userId,
            accountId: account.id,
            provider: account.provider,
            units: item.units,
            creditsCalculated: fullCredits,
            creditsAwarded,
            status,
            reviewFlag: reviewFlag && status === 'PENDING',
            workDate,
            identityKey,
            nextWatermark: item.nextWatermark,
            evidence: {
              provider: account.provider,
              accountId: account.id,
              accountLabel: account.label,
              accountIdentifier: account.identifier,
              ...item.evidence,
              ...(bonusApplied
                ? { bonus_applied: true, bonus_multiplier: bonusMultiplier }
                : {}),
              ...(zeroCreditReason ? { zero_credit_reason: zeroCreditReason } : {}),
              ...(reviewFlag ? { review_reason: 'Above the review threshold for this work type' } : {}),
            },
          });
          // A duplicate identity is a no-op: no submission, no ledger, no summary.
          if (!ingested.inserted) continue;

          newItems += 1;
          if (status === 'APPROVED' && (creditsAwarded ?? 0) > 0) creditedItems += 1;
          else if (status === 'APPROVED') zeroCreditItems += 1;
          else reviewItems += 1;

          accountCredits += creditsAwarded ?? 0;
          accountUnits += item.units;
          work.push({
            name: wt.name,
            units: item.units,
            credits: creditsAwarded ?? 0,
            status,
            reviewFlag: reviewFlag && status === 'PENDING',
            creditsCalculated: fullCredits,
            ...(zeroCreditReason ? { zeroCreditReason } : {}),
            attributes: {
              ...(item.attributes ?? {}),
              ...(bonusApplied ? { bonus: `early-bird bonus ${bonusMultiplier}× applied` } : {}),
              ...(zeroCreditReason ? { note: zeroCreditReason } : {}),
              ...(reviewFlag && status === 'PENDING' ? { note: 'sent to parent review' } : {}),
            },
          });
        }

        // Watermark-only advances (for example the daily earning-window reset)
        // are persisted without creating a work submission or ledger entry.
        const workTypesWithItems = new Set(
          result.items.filter((item) => item.units > 0).map((item) => item.workTypeId)
        );
        for (const update of result.watermarkUpdates ?? []) {
          if (workTypesWithItems.has(update.workTypeId)) continue;
          await deps.saveWatermark(update.workTypeId, account.id, update.watermark);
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
          newItems,
          creditedItems,
          reviewItems,
          zeroCreditItems,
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

  const totals = {
    newItems: summaries.reduce((sum, s) => sum + (s.newItems ?? 0), 0),
    creditedItems: summaries.reduce((sum, s) => sum + (s.creditedItems ?? 0), 0),
    reviewItems: summaries.reduce((sum, s) => sum + (s.reviewItems ?? 0), 0),
    zeroCreditItems: summaries.reduce((sum, s) => sum + (s.zeroCreditItems ?? 0), 0),
  };

  await deps.finishRun(runId, status, { accounts: summaries }, totalCredits, runError);

  return {
    runId,
    status,
    creditsAwarded: totalCredits,
    accounts: summaries,
    ...totals,
    ...(runError ? { error: runError } : {}),
  };
}

/**
 * Transactional ingestion: the unique ingestion identity, submission row,
 * optional ledger entry and advanced watermark commit together. If any step
 * fails nothing is committed, so the watermark does not advance and the next
 * run retries the same item (spec §7.4).
 */
async function defaultIngestSubmission(input: IngestInput): Promise<IngestResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const ing = await client.query<{ id: string }>(
      `INSERT INTO work_ingestions (user_id, user_account_id, work_type_id, provider, identity_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_account_id, work_type_id, provider, identity_key) DO NOTHING
       RETURNING id`,
      [input.userId, input.accountId, input.workTypeId, input.provider, input.identityKey]
    );
    if (!ing.rows[0]) {
      await client.query('ROLLBACK');
      return { inserted: false };
    }

    const bonusApplied = input.evidence.bonus_applied === true;
    const bonusMultiplier =
      typeof input.evidence.bonus_multiplier === 'number' ? input.evidence.bonus_multiplier : 1;
    const sub = await client.query<{ id: string }>(
      `INSERT INTO work_submissions
         (user_id, user_account_id, work_type_id, units_claimed, credits_calculated,
          credits_awarded, source, status, evidence_json, work_date, review_flag)
       VALUES ($1, $2, $3, $4, $5, $6, 'AUTO_SCRIPT', $7, $8, $9::date, $10)
       RETURNING id`,
      [
        input.userId,
        input.accountId,
        input.workTypeId,
        input.units,
        input.creditsCalculated,
        input.creditsAwarded,
        input.status,
        JSON.stringify(input.evidence),
        input.workDate,
        input.reviewFlag,
      ]
    );
    const submissionId = sub.rows[0].id;
    await client.query(`UPDATE work_ingestions SET submission_id = $1 WHERE id = $2`, [
      submissionId,
      ing.rows[0].id,
    ]);

    if (input.status === 'APPROVED' && (input.creditsAwarded ?? 0) > 0) {
      const reason = bonusApplied
        ? `Auto-approved: work type ${input.workTypeId} (bonus ${bonusMultiplier}×)`
        : `Auto-approved: work type ${input.workTypeId}`;
      await appendLedgerWithClient(client, {
        userId: input.userId,
        delta: input.creditsAwarded as number,
        reason,
        submissionId,
      });
    }

    await client.query(
      `INSERT INTO provider_watermarks
         (work_type_id, user_account_id, last_synced_at, last_counter, synced_day, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (work_type_id, user_account_id) DO UPDATE SET
         last_synced_at = EXCLUDED.last_synced_at,
         last_counter = EXCLUDED.last_counter,
         synced_day = EXCLUDED.synced_day,
         updated_at = now()`,
      [
        input.workTypeId,
        input.accountId,
        input.nextWatermark.lastSyncedAt,
        input.nextWatermark.lastCounter,
        input.nextWatermark.syncedDay,
      ]
    );

    await client.query('COMMIT');
    return { inserted: true, submissionId };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export const defaultRunnerDeps: RunnerDeps = {
  adapters: providerAdapters,
  async getWorkTypes(): Promise<WorkTypeConfig[]> {
    return many<WorkTypeConfig>(
      `SELECT id, name, automation_key, credit_per_unit, daily_cap_units, cap_mode, auto_approve, verification_mode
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
  async saveWatermark(
    workTypeId: string,
    accountId: string,
    watermark: WatermarkState
  ): Promise<void> {
    await query(
      `INSERT INTO provider_watermarks
         (work_type_id, user_account_id, last_synced_at, last_counter, synced_day, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (work_type_id, user_account_id) DO UPDATE SET
         last_synced_at = EXCLUDED.last_synced_at,
         last_counter = EXCLUDED.last_counter,
         synced_day = EXCLUDED.synced_day,
         updated_at = now()`,
      [
        workTypeId,
        accountId,
        watermark.lastSyncedAt,
        watermark.lastCounter,
        watermark.syncedDay,
      ]
    );
  },
  ingestSubmission: defaultIngestSubmission,
  async computeCredits(
    workTypeId: string,
    userId: string,
    units: number,
    options?: { workDate?: string }
  ) {
    const settings = await getSettings();
    return computeCredits(workTypeId, userId, units, new Date(), settings.timezone, {
      workDate: options?.workDate,
    });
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
