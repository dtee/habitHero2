/**
 * CreditService — the ONLY writer of credit_ledger.
 * Ledger is append-only: every credit change INSERTs a row; balances are
 * derived from SUM(delta) (see user_balances view). No UPDATE/DELETE here.
 *
 * Cap semantics follow specs/spec.md §7.2:
 *   hard_cap    -> request above the remaining daily unit limit is rejected
 *                  (never silently clamped or partially accepted)
 *   uncapped    -> no daily limit
 *   soft_review -> never blocks; over-threshold items are credited in full and
 *                  flagged so they route to Pending parent review
 */
import type { PoolClient } from 'pg';
import { query, one, many } from '../db/pool.js';

export interface LedgerEntry {
  userId: string;
  delta: number;
  reason: string;
  submissionId?: string;
  redemptionId?: string;
  createdBy?: string;
}

export async function appendLedger(entry: LedgerEntry): Promise<void> {
  await query(
    `INSERT INTO credit_ledger (user_id, delta, reason, submission_id, redemption_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [entry.userId, entry.delta, entry.reason, entry.submissionId ?? null, entry.redemptionId ?? null, entry.createdBy ?? null]
  );
}

/**
 * Transactional variant used by automated ingestion, so the submission,
 * ledger entry and watermark commit atomically (spec §7.4). Same writer rules:
 * append-only INSERT.
 */
export async function appendLedgerWithClient(client: PoolClient, entry: LedgerEntry): Promise<void> {
  await client.query(
    `INSERT INTO credit_ledger (user_id, delta, reason, submission_id, redemption_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [entry.userId, entry.delta, entry.reason, entry.submissionId ?? null, entry.redemptionId ?? null, entry.createdBy ?? null]
  );
}

export async function getBalance(userId: string): Promise<number> {
  const row = await one<{ balance: string }>(
    `SELECT balance FROM user_balances WHERE user_id = $1`,
    [userId]
  );
  return row ? Number(row.balance) : 0;
}

export async function getLifetime(userId: string): Promise<{ earned: number; spent: number }> {
  const row = await one<{ lifetime_earned: string; lifetime_spent: string }>(
    `SELECT lifetime_earned, lifetime_spent FROM user_balances WHERE user_id = $1`,
    [userId]
  );
  return row ? { earned: Number(row.lifetime_earned), spent: Number(row.lifetime_spent) } : { earned: 0, spent: 0 };
}

/**
 * True when `localTime` ('HH:MM:SS' wall clock) falls inside a bonus window
 * defined by `start`/`end` ('HH:MM:SS' or null). When `end` is earlier than
 * `start` the window wraps past midnight (e.g. 22:00 → 06:00).
 */
export function inBonusWindow(
  start: string | null,
  end: string | null,
  localTime: string
): boolean {
  if (start === null || end === null) return false;
  if (start <= end) return localTime >= start && localTime <= end;
  return localTime >= start || localTime <= end;
}

/** Household-timezone 'HH:MM:SS' wall clock for a given instant. */
export function localTimeString(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

/** Household-timezone 'YYYY-MM-DD' calendar date for a given instant. */
export function householdDateString(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Parse the household `backdating.enabled_days` setting; 0 means disabled. */
export function parseBackdatingDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(365, Math.floor(value));
}

/** Add (or subtract) whole days to a YYYY-MM-DD calendar date. */
export function addDays(dateOnly: string, days: number): string {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export type CapMode = 'hard_cap' | 'uncapped' | 'soft_review';

export interface CapEvaluationInput {
  capMode: CapMode;
  dailyCapUnits: number | null;
  creditPerUnit: number;
  claimedUnits: number;
  usedToday: number;
  bonusMultiplier?: number;
  bonusApplied?: boolean;
}

export interface CapEvaluation {
  /** Credits that would be awarded (full amount; hard-cap rejects instead). */
  credits: number;
  /** Rate × units before cap rejection (snapshot for zero-credit auto items). */
  fullCredits: number;
  capMode: CapMode;
  cap: number | null;
  usedToday: number;
  remaining: number | null;
  /** True when a hard_cap request exceeds the remaining daily limit. */
  overLimit: boolean;
  /** True when a soft_review request pushes today above the threshold. */
  reviewFlag: boolean;
  bonusApplied: boolean;
  bonusMultiplier: number;
}

/**
 * Pure cap + credit evaluation (no DB). Used by computeCredits and unit tests.
 *
 * hard_cap: usedToday counts Pending + awarded units; a request above the
 * remaining limit is rejected as a whole (credits = 0, overLimit = true).
 * uncapped: no limit; full credits.
 * soft_review: full credits always; reviewFlag when used + claimed > threshold.
 */
export function evaluateCap(input: CapEvaluationInput): CapEvaluation {
  const { capMode, claimedUnits, usedToday } = input;
  const cap = capMode === 'uncapped' ? null : input.dailyCapUnits;
  const bonusMultiplier = Math.max(1, input.bonusMultiplier ?? 1);
  const bonusApplied = Boolean(input.bonusApplied) && bonusMultiplier > 1;
  const rate = input.creditPerUnit * (bonusApplied ? bonusMultiplier : 1);
  const fullCredits = Math.round(claimedUnits * rate);

  if (capMode === 'hard_cap') {
    if (cap === null) {
      // Misconfigured work type: treat as unable to accept (safety).
      return {
        credits: 0,
        fullCredits,
        capMode,
        cap: null,
        usedToday,
        remaining: 0,
        overLimit: true,
        reviewFlag: false,
        bonusApplied,
        bonusMultiplier,
      };
    }
    const remaining = Math.max(0, cap - usedToday);
    const overLimit = claimedUnits > remaining;
    return {
      credits: overLimit ? 0 : Math.round(claimedUnits * rate),
      fullCredits,
      capMode,
      cap,
      usedToday,
      remaining,
      overLimit,
      reviewFlag: false,
      bonusApplied,
      bonusMultiplier,
    };
  }

  if (capMode === 'soft_review') {
    const threshold = cap ?? input.dailyCapUnits ?? null;
    const reviewFlag = threshold !== null && usedToday + claimedUnits > threshold;
    return {
      credits: Math.round(claimedUnits * rate),
      fullCredits,
      capMode,
      cap: threshold,
      usedToday,
      remaining: threshold === null ? null : Math.max(0, threshold - usedToday),
      overLimit: false,
      reviewFlag,
      bonusApplied,
      bonusMultiplier,
    };
  }

  // uncapped
  return {
    credits: Math.round(claimedUnits * rate),
    fullCredits,
    capMode: 'uncapped',
    cap: null,
    usedToday,
    remaining: null,
    overLimit: false,
    reviewFlag: false,
    bonusApplied,
    bonusMultiplier,
  };
}

export interface ComputeCreditsOptions {
  /** Household work date (YYYY-MM-DD); defaults to today in the household tz. */
  workDate?: string;
  /** Exclude this submission's own units from the daily tally (pending edits). */
  excludeSubmissionId?: string;
}

/**
 * Credit math from specs/spec.md §7.2: linear rate × units with per-work-type
 * cap mode. Daily accounting counts units, not credits, for one household work
 * day. Rejected/cancelled items release units; Adjusted items keep them.
 */
export async function computeCredits(
  workTypeId: string,
  userId: string,
  claimedUnits: number,
  now: Date = new Date(),
  timezone?: string,
  options: ComputeCreditsOptions = {}
): Promise<CapEvaluation> {
  const wt = await one<{
    credit_per_unit: number;
    daily_cap_units: string | null;
    cap_mode: CapMode | null;
    name: string;
    bonus_window_start: string | null;
    bonus_window_end: string | null;
    bonus_multiplier: string | number;
  }>(
    `SELECT credit_per_unit, daily_cap_units, cap_mode, name, bonus_window_start, bonus_window_end, bonus_multiplier
     FROM work_types WHERE id = $1 AND is_active = true`,
    [workTypeId]
  );
  if (!wt) throw new Error('work_type not found or inactive');

  let tz = timezone;
  if (!tz) {
    const row = await one<{ value: string }>(`SELECT value FROM settings WHERE key = 'timezone'`);
    tz = row?.value ?? 'America/Los_Angeles';
  }
  const workDate = options.workDate ?? householdDateString(now, tz);

  // Units that count toward today's cap/tally: Pending + awarded items for
  // this user, work type and work date. Zero-credit informational automated
  // items at a full hard cap consume no further units. Rejected/Cancelled do
  // not count. An edited item excludes its own previous quantity.
  const usedRow = await one<{ used: string }>(
    `SELECT COALESCE(SUM(ws.units_claimed), 0) AS used
     FROM work_submissions ws
     WHERE ws.user_id = $1 AND ws.work_type_id = $2
       AND ws.status IN ('PENDING','APPROVED')
       AND NOT (ws.source = 'AUTO_SCRIPT' AND ws.credits_awarded = 0)
       AND COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $3)::date) = $4::date
       AND ($5::uuid IS NULL OR ws.id <> $5::uuid)`,
    [userId, workTypeId, tz, workDate, options.excludeSubmissionId ?? null]
  );
  const usedToday = usedRow ? Number(usedRow.used) : 0;

  const capMode: CapMode =
    wt.cap_mode ?? (wt.daily_cap_units !== null ? 'hard_cap' : 'uncapped');
  const bonusMultiplier = Math.max(1, Number(wt.bonus_multiplier ?? 1));
  const bonusApplied =
    bonusMultiplier > 1 &&
    inBonusWindow(wt.bonus_window_start, wt.bonus_window_end, localTimeString(now, tz));

  return evaluateCap({
    capMode,
    dailyCapUnits: wt.daily_cap_units !== null ? Number(wt.daily_cap_units) : null,
    creditPerUnit: wt.credit_per_unit,
    claimedUnits,
    usedToday,
    bonusMultiplier,
    bonusApplied,
  });
}

/**
 * Resolve the allowed work date for a manual submission.
 * Backdating is off unless `backdating.enabled_days` > 0. Future dates and dates
 * outside the enabled past window are rejected. Returns the resolved YYYY-MM-DD
 * or throws an Error with a user-facing message.
 */
export async function resolveManualWorkDate(
  requested: unknown,
  now: Date = new Date()
): Promise<{ workDate: string; timezone: string; backdateDays: number }> {
  const setting = await one<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'timezone'`
  );
  const tz = setting?.value ?? 'America/Los_Angeles';
  const backdatingRow = await one<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'backdating.enabled_days'`
  );
  const backdateDays = parseBackdatingDays(backdatingRow?.value);
  const today = householdDateString(now, tz);

  if (requested === undefined || requested === null || requested === '') {
    return { workDate: today, timezone: tz, backdateDays };
  }
  const raw = String(requested).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error('workDate must be YYYY-MM-DD');
  }
  // Validate it is a real calendar date (rejects 2026-02-31).
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    throw new Error('workDate must be a valid date');
  }
  if (raw > today) {
    throw new Error('Future work dates are not allowed');
  }
  // Today is the normal submission day even when backdating is disabled.
  if (raw === today) {
    return { workDate: raw, timezone: tz, backdateDays };
  }
  if (backdateDays <= 0) {
    throw new Error('Backdating is not enabled');
  }
  const earliest = addDays(today, -backdateDays);
  if (raw < earliest) {
    throw new Error(`workDate must be within the last ${backdateDays} day${backdateDays === 1 ? '' : 's'}`);
  }
  return { workDate: raw, timezone: tz, backdateDays };
}

/**
 * Sum awarded credits per household work date for a user within [from, to].
 * Used by the Calendar read model. Pending/Rejected/Cancelled contribute 0.
 */
export async function getAwardedByDate(
  userId: string,
  from: string,
  to: string,
  timezone: string
): Promise<Map<string, { credits: number; items: number }>> {
  const rows = await many<{ day: string; credits: string; items: string }>(
    `SELECT COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $4)::date)::text AS day,
            COALESCE(SUM(ws.credits_awarded), 0) AS credits,
            COUNT(*) AS items
     FROM work_submissions ws
     WHERE ws.user_id = $1
       AND ws.status IN ('APPROVED')
       AND COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $4)::date) BETWEEN $2::date AND $3::date
     GROUP BY 1`,
    [userId, from, to, timezone]
  );
  const map = new Map<string, { credits: number; items: number }>();
  for (const row of rows) {
    map.set(row.day, { credits: Number(row.credits), items: Number(row.items) });
  }
  return map;
}
