/**
 * Unified Work Line-Item projection — specs/spec.md §7.1.
 *
 * One normalized item shape is used by Home, Credits → Earn, Calendar and the
 * parent approval queue. Status labels are derived here (one server-side
 * projection); pages must not re-derive them.
 */
import { many, one } from '../db/pool.js';

export type WorkItemDisplayStatus =
  | 'Pending'
  | 'Approved'
  | 'Adjusted'
  | 'Rejected'
  | 'Auto-credited';

export type WorkItemStatusKey =
  | 'pending'
  | 'approved'
  | 'adjusted'
  | 'rejected'
  | 'auto_credited';

export interface WorkItemSourceDetails {
  provider: string | null;
  accountId: string | null;
  accountLabel: string | null;
  accountIdentifier: string | null;
  evidence: Record<string, unknown> | null;
}

export interface UnifiedWorkItem {
  id: string;
  userId: string;
  userName?: string;
  workTypeId: string;
  workTypeName: string;
  unitLabel: string;
  sourceKind: 'manual' | 'auto';
  sourceLabel: string;
  quantity: number;
  creditsCalculated: number;
  creditsAwarded: number;
  status: WorkItemDisplayStatus;
  statusKey: WorkItemStatusKey;
  timestamp: string;
  workDate: string;
  userNote: string | null;
  parentNote: string | null;
  reviewFlag: boolean;
  reviewReason: string | null;
  /** Explanation for a zero-credit Auto-credited item (e.g. daily limit reached). */
  zeroCreditReason: string | null;
  canEdit: boolean;
  canCancel: boolean;
  canResubmit: boolean;
  /** Present only for parent-facing reads. Never sent to normal users. */
  sourceDetails?: WorkItemSourceDetails;
}

export interface WorkItemRow {
  id: string;
  user_id: string;
  user_name?: string;
  user_role?: string;
  work_type_id: string;
  work_type_name: string;
  unit_label: string;
  work_type_active: boolean;
  units_claimed: string | number;
  credits_calculated: number;
  credits_awarded: number | null;
  status: string;
  source: string;
  notes: string | null;
  review_note: string | null;
  submitted_at: Date | string;
  reviewed_at: Date | string | null;
  review_flag: boolean;
  user_account_id: string | null;
  evidence_json: Record<string, unknown> | null;
  account_provider: string | null;
  account_label: string | null;
  account_identifier: string | null;
  work_date: string;
  day: string;
}

const PROVIDER_LABELS: Record<string, string> = {
  keybr: 'Keybr',
  khan_academy: 'Khan Academy',
  lichess: 'Chess',
  chess_com: 'Chess',
};

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function deriveDisplayStatus(row: {
  status: string;
  source: string;
  reviewed_at: Date | string | null;
  credits_calculated: number;
  credits_awarded: number | null;
}): { status: WorkItemDisplayStatus; statusKey: WorkItemStatusKey } {
  if (row.status === 'PENDING') return { status: 'Pending', statusKey: 'pending' };
  if (row.status === 'REJECTED') return { status: 'Rejected', statusKey: 'rejected' };
  if (row.status === 'CANCELLED') return { status: 'Rejected', statusKey: 'rejected' };

  // APPROVED
  const awarded = row.credits_awarded ?? row.credits_calculated;
  if (row.source === 'AUTO_SCRIPT' && row.reviewed_at === null) {
    return { status: 'Auto-credited', statusKey: 'auto_credited' };
  }
  if (awarded !== row.credits_calculated) {
    return { status: 'Adjusted', statusKey: 'adjusted' };
  }
  return { status: 'Approved', statusKey: 'approved' };
}

export function normalizeWorkItem(
  row: WorkItemRow,
  options: { includeSourceDetails?: boolean; includeUser?: boolean } = {}
): UnifiedWorkItem {
  const evidence = row.evidence_json ?? null;
  const provider =
    row.account_provider ??
    (evidence && typeof evidence.provider === 'string' ? evidence.provider : null);
  const sourceKind: 'manual' | 'auto' = row.source === 'MANUAL' ? 'manual' : 'auto';
  const sourceLabel =
    sourceKind === 'manual'
      ? 'Manual'
      : provider
        ? PROVIDER_LABELS[provider] ?? provider.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
        : 'Auto';
  const derived = deriveDisplayStatus({
    status: row.status,
    source: row.source,
    reviewed_at: row.reviewed_at,
    credits_calculated: Number(row.credits_calculated),
    credits_awarded: row.credits_awarded === null ? null : Number(row.credits_awarded),
  });
  const zeroCreditReason =
    evidence && typeof evidence.zero_credit_reason === 'string'
      ? evidence.zero_credit_reason
      : null;
  const isPending = derived.statusKey === 'pending';
  const isManual = sourceKind === 'manual';
  const item: UnifiedWorkItem = {
    id: row.id,
    userId: row.user_id,
    workTypeId: row.work_type_id,
    workTypeName: row.work_type_name,
    unitLabel: row.unit_label,
    sourceKind,
    sourceLabel,
    quantity: Number(row.units_claimed),
    creditsCalculated: Number(row.credits_calculated),
    creditsAwarded: row.credits_awarded === null ? 0 : Number(row.credits_awarded),
    status: derived.status,
    statusKey: derived.statusKey,
    timestamp: toIso(row.submitted_at) ?? new Date(0).toISOString(),
    workDate: row.work_date,
    userNote: row.notes,
    parentNote: row.review_note,
    reviewFlag: Boolean(row.review_flag),
    reviewReason: row.review_flag ? 'Above the review threshold for this work type' : null,
    zeroCreditReason,
    // Users can edit/cancel only Pending manual items; a disabled work type can
    // still be cancelled but not edited (spec §7.3).
    canEdit: isPending && isManual && row.work_type_active,
    canCancel: isPending && isManual,
    canResubmit: derived.statusKey === 'rejected',
  };
  if (options.includeUser) {
    item.userName = row.user_name ?? undefined;
  }
  if (options.includeSourceDetails) {
    item.sourceDetails = {
      provider,
      accountId: row.user_account_id,
      accountLabel: row.account_label,
      accountIdentifier: row.account_identifier,
      evidence,
    };
  }
  return item;
}

/** Common SELECT for line items. `$tz` is the placeholder for the household timezone. */
function selectLineItems(tzPlaceholder: string): string {
  return `SELECT ws.id, ws.user_id, ws.work_type_id, ws.units_claimed,
                 ws.credits_calculated, ws.credits_awarded, ws.status, ws.source,
                 ws.notes, ws.review_note, ws.submitted_at, ws.reviewed_at,
                 ws.review_flag, ws.user_account_id, ws.evidence_json,
                 wt.name AS work_type_name, wt.unit_label, wt.is_active AS work_type_active,
                 ua.provider AS account_provider, ua.label AS account_label,
                 ua.identifier AS account_identifier,
                 u.display_name AS user_name, u.role AS user_role,
                 COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE ${tzPlaceholder})::date)::text AS work_date,
                 COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE ${tzPlaceholder})::date)::text AS day
          FROM work_submissions ws
          JOIN work_types wt ON wt.id = ws.work_type_id
          LEFT JOIN user_accounts ua ON ua.id = ws.user_account_id
          JOIN users u ON u.id = ws.user_id`;
}

/**
 * Line items for one household day. Pass `userId` for a single-user scope or
 * omit it for All users (parent only; excludes admin accounts).
 */
export async function listLineItemsForDay(input: {
  userId?: string;
  date: string;
  timezone: string;
  includeSourceDetails: boolean;
  includeUser?: boolean;
  /** Include CANCELLED rows (parent audit use only). Default false. */
  includeCancelled?: boolean;
}): Promise<UnifiedWorkItem[]> {
  const conditions: string[] = [];
  const params: unknown[] = [input.date, input.timezone];
  if (input.userId) {
    params.push(input.userId);
    conditions.push(`ws.user_id = $${params.length}`);
  } else {
    conditions.push(`u.role = 'user'`);
  }
  if (!input.includeCancelled) conditions.push(`ws.status <> 'CANCELLED'`);
  conditions.push(
    `COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $2)::date) = $1::date`
  );
  const rows = await many<WorkItemRow>(
    `${selectLineItems('$2')} WHERE ${conditions.join(' AND ')}
     ORDER BY ws.submitted_at DESC, ws.id DESC`,
    params
  );
  return rows.map((row) =>
    normalizeWorkItem(row, {
      includeSourceDetails: input.includeSourceDetails,
      includeUser: input.includeUser ?? !input.userId,
    })
  );
}

/** Latest line items for a user (all statuses except cancelled), newest first. */
export async function listRecentItems(
  userId: string,
  timezone: string,
  limit = 5,
  includeSourceDetails = false
): Promise<UnifiedWorkItem[]> {
  const rows = await many<WorkItemRow>(
    `${selectLineItems('$2')}
     WHERE ws.user_id = $1 AND ws.status <> 'CANCELLED'
     ORDER BY ws.submitted_at DESC, ws.id DESC
     LIMIT $3`,
    [userId, timezone, limit]
  );
  return rows.map((row) => normalizeWorkItem(row, { includeSourceDetails }));
}

/** Parent approval queue: all PENDING manual and auto items, oldest first. */
export async function listPendingQueue(
  timezone: string
): Promise<UnifiedWorkItem[]> {
  const rows = await many<WorkItemRow>(
    `${selectLineItems('$1')}
     WHERE ws.status = 'PENDING'
     ORDER BY ws.submitted_at ASC, ws.id ASC`,
    [timezone]
  );
  return rows.map((row) =>
    normalizeWorkItem(row, { includeSourceDetails: true, includeUser: true })
  );
}

/** Line items in a household date range for one user or all users. */
export async function listLineItemsInRange(input: {
  userId?: string;
  from: string;
  to: string;
  timezone: string;
  includeSourceDetails: boolean;
  includeUser?: boolean;
  excludeCancelled?: boolean;
}): Promise<UnifiedWorkItem[]> {
  const conditions: string[] = [];
  const params: unknown[] = [input.from, input.to, input.timezone];
  if (input.userId) {
    params.push(input.userId);
    conditions.push(`ws.user_id = $${params.length}`);
  } else {
    conditions.push(`u.role = 'user'`);
  }
  if (input.excludeCancelled !== false) conditions.push(`ws.status <> 'CANCELLED'`);
  conditions.push(
    `COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $3)::date) BETWEEN $1::date AND $2::date`
  );
  const rows = await many<WorkItemRow>(
    `${selectLineItems('$3')} WHERE ${conditions.join(' AND ')}
     ORDER BY ws.submitted_at DESC, ws.id DESC`,
    params
  );
  return rows.map((row) =>
    normalizeWorkItem(row, {
      includeSourceDetails: input.includeSourceDetails,
      includeUser: input.includeUser ?? !input.userId,
    })
  );
}

/** Fetch one item (optionally scoped to an owner). */
export async function getWorkItemById(
  id: string,
  timezone: string,
  options: { userId?: string; includeSourceDetails?: boolean; includeUser?: boolean } = {}
): Promise<UnifiedWorkItem | null> {
  const params: unknown[] = [id, timezone];
  let ownerClause = '';
  if (options.userId) {
    params.push(options.userId);
    ownerClause = ` AND ws.user_id = $${params.length}`;
  }
  const row = await one<WorkItemRow>(
    `${selectLineItems('$2')} WHERE ws.id = $1${ownerClause}`,
    params
  );
  if (!row) return null;
  return normalizeWorkItem(row, {
    includeSourceDetails: options.includeSourceDetails,
    includeUser: options.includeUser ?? !options.userId,
  });
}

export async function getHouseholdTimezone(): Promise<string> {
  const row = await one<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'timezone'`
  );
  return row?.value ?? 'America/Los_Angeles';
}
