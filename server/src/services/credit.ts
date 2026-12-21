/**
 * CreditService — the ONLY writer of credit_ledger.
 * Ledger is append-only: every credit change INSERTs a row; balances are
 * derived from SUM(delta) (see user_balances view). No UPDATE/DELETE here.
 */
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
 * Credit math from credit-economy.md: linear rate × units, clamped by the
 * remaining daily cap. Units already used today (approved submissions) count
 * toward the cap so auto-checks and manual submissions can't stack past it.
 */
export async function computeCredits(
  workTypeId: string,
  userId: string,
  claimedUnits: number
): Promise<{ credits: number; usedToday: number; cap: number | null; capped: boolean }> {
  const wt = await one<{ credit_per_unit: number; daily_cap_units: string | null; name: string }>(
    `SELECT credit_per_unit, daily_cap_units, name FROM work_types WHERE id = $1 AND is_active = true`,
    [workTypeId]
  );
  if (!wt) throw new Error('work_type not found or inactive');

  const usedRow = await one<{ used: string }>(
    `SELECT COALESCE(SUM(units_claimed), 0) AS used
     FROM work_submissions
     WHERE user_id = $1 AND work_type_id = $2
       AND status IN ('APPROVED','PENDING')
       AND submitted_at >= date_trunc('day', now() AT TIME ZONE (SELECT value FROM settings WHERE key = 'timezone'))`,
    [userId, workTypeId]
  );
  const usedToday = usedRow ? Number(usedRow.used) : 0;

  let cap: number | null = wt.daily_cap_units ? Number(wt.daily_cap_units) : null;
  let remaining = cap === null ? claimedUnits : Math.max(0, cap - usedToday);
  const allowed = Math.min(claimedUnits, remaining);
  const credits = Math.round(allowed * wt.credit_per_unit);
  return { credits, usedToday, cap, capped: allowed < claimedUnits };
}
