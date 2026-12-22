/**
 * Calendar read model — specs/spec.md §8.
 *
 * One role-scoped query shape for Day, 3–4 Days, Week and Month. All range
 * boundaries, "today", work-date grouping, streak and marker days use the
 * configured household timezone. Users may only read their own data; parents
 * may read All users or one selected user.
 */
import { many, one } from '../db/pool.js';
import { addDays, householdDateString } from './credit.js';
import { listLineItemsForDay, type UnifiedWorkItem } from './workItems.js';

export type CalendarView = 'day' | '3-4-days' | 'week' | 'month';

export interface CalendarScopeUser {
  id: string;
  name: string;
  color: string;
  initial: string;
}

export interface CalendarDayUser {
  userId: string;
  userName: string;
  color: string;
  initial: string;
  earn: number;
  burn: number;
  unlocked: boolean;
  parentBlocked: boolean;
  /** 0..1 earned-credit density for Month view; null for other views. */
  density: number | null;
}

export interface CalendarDay {
  date: string;
  earn: number;
  burn: number;
  unlocked: boolean;
  parentBlocked: boolean;
  users: CalendarDayUser[];
}

export interface CalendarSelectedDay {
  date: string;
  earn: number;
  burn: number;
  users: Array<CalendarDayUser & { streak: number }>;
  items: UnifiedWorkItem[];
  breakdown: Array<{
    userId: string;
    userName: string;
    workTypeName: string;
    credits: number;
    items: number;
  }>;
  redemptions: Array<{
    userId: string;
    userName: string;
    packageName: string;
    creditsSpent: number;
    status: string;
    startsAt: string;
    endsAt: string;
  }>;
  bypasses: Array<{
    id: string;
    reason: string;
    startsAt: string;
    endsAt: string | null;
    requestedBy: string;
  }>;
  adjustments: Array<{
    userId: string;
    userName: string;
    delta: number;
    reason: string;
    createdAt: string;
  }>;
}

export interface CalendarData {
  view: CalendarView;
  date: string;
  range: { from: string; to: string };
  today: string;
  timezone: string;
  viewing: { scope: 'self' | 'all' | 'user'; userId?: string; userName?: string };
  users: CalendarScopeUser[];
  viewingOptions: Array<{ id: string; name: string }>;
  days: CalendarDay[];
  selectedDay: CalendarSelectedDay;
}

const PALETTE = [
  '#2563eb',
  '#db2777',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#0891b2',
  '#dc2626',
  '#4d7c0f',
];

export class CalendarScopeError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'CalendarScopeError';
  }
}

function isDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateToUtcDate(dateOnly: string): Date {
  return new Date(`${dateOnly}T00:00:00Z`);
}

export function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  let cursor = from;
  while (cursor <= to && days.length < 366) {
    days.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return days;
}

export function mondayStart(dateOnly: string): string {
  const day = dateToUtcDate(dateOnly).getUTCDay(); // 0=Sun..6=Sat
  const offset = (day + 6) % 7; // Monday=0
  return addDays(dateOnly, -offset);
}

export function monthBounds(dateOnly: string): { from: string; to: string } {
  const d = dateToUtcDate(dateOnly);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const first = new Date(Date.UTC(year, month, 1));
  const last = new Date(Date.UTC(year, month + 1, 0));
  return {
    from: first.toISOString().slice(0, 10),
    to: last.toISOString().slice(0, 10),
  };
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function normalizeView(raw: unknown): CalendarView {
  if (raw === '3-4-days' || raw === 'week' || raw === 'month' || raw === 'day') return raw;
  return 'day';
}

/**
 * Compute the consecutive-day streak ending on `endDate` for each user.
 * A day counts only when the user has at least one awarded work item > 0.
 */
export function computeStreaks(
  awardedDays: Map<string, Set<string>>,
  endDate: string
): Map<string, number> {
  const result = new Map<string, number>();
  for (const [userId, dates] of awardedDays) {
    let streak = 0;
    let cursor = endDate;
    // Bound at 400 iterations to avoid pathological loops.
    for (let i = 0; i < 400; i++) {
      if (!dates.has(cursor)) break;
      streak += 1;
      cursor = addDays(cursor, -1);
    }
    result.set(userId, streak);
  }
  return result;
}

export interface CalendarInput {
  viewer: { id: string; role: 'admin' | 'user' };
  /** Parent Viewing target: omitted/'all' for All users, or a user id. Users are ignored (self only). */
  viewingUserId?: string | null;
  view?: unknown;
  date?: unknown;
  /** 3 or 4 for the 3–4 Days window (client picks by viewport); default 4. */
  days?: unknown;
}

export async function getCalendarData(input: CalendarInput): Promise<CalendarData> {
  const timezoneRow = await one<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'timezone'`
  );
  const timezone = timezoneRow?.value ?? 'America/Los_Angeles';
  const today = householdDateString(new Date(), timezone);

  const rawDate = typeof input.date === 'string' && input.date ? input.date : today;
  if (!isDateOnly(rawDate)) {
    throw new CalendarScopeError(400, 'date must be YYYY-MM-DD');
  }
  const date = rawDate;
  const view = normalizeView(input.view);

  // All family users, ordered stably so each user keeps one colour/initial.
  const allUsers = await many<{ id: string; display_name: string; role: string }>(
    `SELECT id, display_name, role FROM users ORDER BY created_at, id`
  );
  const familyUsers = allUsers.filter((u) => u.role === 'user');
  const colorFor = (id: string): { color: string; initial: string } => {
    const idx = Math.max(0, allUsers.findIndex((u) => u.id === id));
    const name = allUsers.find((u) => u.id === id)?.display_name ?? '?';
    return { color: PALETTE[idx % PALETTE.length], initial: name.trim().charAt(0).toUpperCase() || '?' };
  };

  // Resolve scope. Users always read self; a parent may read All users or one user.
  let scope: 'self' | 'all' | 'user';
  let scopeUserIds: string[];
  let viewing: CalendarData['viewing'];
  if (input.viewer.role !== 'admin') {
    if (input.viewingUserId && input.viewingUserId !== 'all' && input.viewingUserId !== input.viewer.id) {
      throw new CalendarScopeError(403, 'You can only view your own calendar');
    }
    scope = 'self';
    scopeUserIds = [input.viewer.id];
    viewing = { scope: 'self' };
  } else if (!input.viewingUserId || input.viewingUserId === 'all') {
    scope = 'all';
    scopeUserIds = familyUsers.map((u) => u.id);
    viewing = { scope: 'all' };
  } else {
    const target = allUsers.find((u) => u.id === input.viewingUserId);
    if (!target) throw new CalendarScopeError(404, 'User not found');
    scope = 'user';
    scopeUserIds = [target.id];
    viewing = { scope: 'user', userId: target.id, userName: target.display_name };
  }
  const scopeUsers: CalendarScopeUser[] = scopeUserIds.map((id) => {
    const u = allUsers.find((x) => x.id === id);
    const { color, initial } = colorFor(id);
    return { id, name: u?.display_name ?? 'Unknown', color, initial };
  });
  const scopeSet = new Set(scopeUserIds);
  const userById = new Map(allUsers.map((u) => [u.id, u]));

  // Range by view.
  let from: string;
  let to: string;
  if (view === 'day') {
    from = date;
    to = date;
  } else if (view === '3-4-days') {
    const n = Number(input.days) === 3 ? 3 : 4;
    to = date;
    from = addDays(date, -(n - 1));
  } else if (view === 'week') {
    from = mondayStart(date);
    to = addDays(from, 6);
  } else {
    ({ from, to } = monthBounds(date));
  }
  const dates = eachDay(from, to);

  if (scopeUserIds.length === 0) {
    const emptyDay: CalendarSelectedDay = {
      date,
      earn: 0,
      burn: 0,
      users: [],
      items: [],
      breakdown: [],
      redemptions: [],
      bypasses: [],
      adjustments: [],
    };
    return {
      view,
      date,
      range: { from, to },
      today,
      timezone,
      viewing,
      users: [],
      viewingOptions: input.viewer.role === 'admin' ? familyUsers.map((u) => ({ id: u.id, name: u.display_name })) : [],
      days: dates.map((d) => ({
        date: d,
        earn: 0,
        burn: 0,
        unlocked: false,
        parentBlocked: false,
        users: [],
      })),
      selectedDay: emptyDay,
    };
  }

  // Awarded credits per user/day (Approved includes Adjusted and Auto-credited).
  const earnRows = await many<{ user_id: string; day: string; earn: number; items: number }>(
    `SELECT ws.user_id,
            COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $4)::date)::text AS day,
            COALESCE(SUM(ws.credits_awarded), 0)::int AS earn,
            COUNT(*)::int AS items
     FROM work_submissions ws
     WHERE ws.user_id = ANY($1::uuid[])
       AND ws.status = 'APPROVED'
       AND COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $4)::date) BETWEEN $2::date AND $3::date
     GROUP BY 1, 2`,
    [scopeUserIds, from, to, timezone]
  );
  const earnByUserDay = new Map<string, Map<string, { earn: number; items: number }>>();
  for (const row of earnRows) {
    if (!earnByUserDay.has(row.user_id)) earnByUserDay.set(row.user_id, new Map());
    earnByUserDay.get(row.user_id)!.set(row.day, { earn: Number(row.earn), items: Number(row.items) });
  }

  // Burn = credits spent on access redemptions created on that household day.
  const burnRows = await many<{ user_id: string; day: string; burn: number }>(
    `SELECT r.user_id, (r.created_at AT TIME ZONE $4)::date::text AS day,
            COALESCE(SUM(r.credits_spent), 0)::int AS burn
     FROM access_redemptions r
     WHERE r.user_id = ANY($1::uuid[])
       AND (r.created_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
     GROUP BY 1, 2`,
    [scopeUserIds, from, to, timezone]
  );
  const burnMap = new Map<string, number>();
  for (const row of burnRows) burnMap.set(`${row.user_id}:${row.day}`, Number(row.burn));

  // Unlocked: any redemption or manual bypass active for that user during the day.
  const unlockedRows = await many<{ user_id: string; day: string }>(
    `SELECT DISTINCT u.id AS user_id, (g.d::date)::text AS day
     FROM users u
     CROSS JOIN generate_series($2::date::timestamp, $3::date::timestamp, interval '1 day') g(d)
     WHERE u.id = ANY($1::uuid[])
       AND (
         EXISTS (
           SELECT 1 FROM access_redemptions r
           WHERE r.user_id = u.id AND r.status <> 'REVOKED'
             AND r.starts_at < ((g.d + interval '1 day') AT TIME ZONE $4)
             AND r.ends_at > (g.d AT TIME ZONE $4)
         )
         OR EXISTS (
           SELECT 1 FROM manual_bypass mb
           WHERE mb.status = 'ACTIVE'
             AND mb.starts_at < ((g.d + interval '1 day') AT TIME ZONE $4)
             AND (mb.ends_at IS NULL OR mb.ends_at > (g.d AT TIME ZONE $4))
             AND (
               mb.user_id = u.id
               OR mb.device_id IN (SELECT id FROM devices WHERE user_id = u.id)
               OR mb.group_id IN (SELECT DISTINCT group_id FROM devices WHERE user_id = u.id)
             )
         )
       )`,
    [scopeUserIds, from, to, timezone]
  );
  const unlockedSet = new Set(unlockedRows.map((r) => `${r.user_id}:${r.day}`));

  // Parent-blocked: any recorded force-block interval overlapping the day.
  const blockedRows = await many<{ user_id: string; day: string }>(
    `SELECT DISTINCT f.user_id, (g.d::date)::text AS day
     FROM force_block_intervals f
     JOIN generate_series($2::date::timestamp, $3::date::timestamp, interval '1 day') g(d)
       ON f.started_at < ((g.d + interval '1 day') AT TIME ZONE $4)
      AND (f.ended_at IS NULL OR f.ended_at > (g.d AT TIME ZONE $4))
     WHERE f.user_id = ANY($1::uuid[])`,
    [scopeUserIds, from, to, timezone]
  );
  const blockedSet = new Set(blockedRows.map((r) => `${r.user_id}:${r.day}`));

  // Streak ending on the selected day: awarded > 0 on consecutive household days.
  const streakRows = await many<{ user_id: string; day: string }>(
    `SELECT DISTINCT ws.user_id,
            COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $4)::date)::text AS day
     FROM work_submissions ws
     WHERE ws.user_id = ANY($1::uuid[])
       AND ws.status = 'APPROVED'
       AND COALESCE(ws.credits_awarded, 0) > 0
       AND COALESCE(ws.work_date, (ws.submitted_at AT TIME ZONE $4)::date)
           BETWEEN $2::date AND $3::date`,
    [scopeUserIds, addDays(date, -400), date, timezone]
  );
  const awardedDaySets = new Map<string, Set<string>>();
  for (const row of streakRows) {
    if (!awardedDaySets.has(row.user_id)) awardedDaySets.set(row.user_id, new Set());
    awardedDaySets.get(row.user_id)!.add(row.day);
  }
  const streaks = computeStreaks(awardedDaySets, date);

  // Month density scales each user's day against their busiest day in the month.
  const maxEarnByUser = new Map<string, number>();
  for (const userId of scopeUserIds) {
    let max = 0;
    for (const d of dates) {
      const e = earnByUserDay.get(userId)?.get(d)?.earn ?? 0;
      if (e > max) max = e;
    }
    maxEarnByUser.set(userId, max);
  }

  const days: CalendarDay[] = dates.map((d) => {
    const users: CalendarDayUser[] = scopeUsers.map((u) => {
      const earn = earnByUserDay.get(u.id)?.get(d)?.earn ?? 0;
      const burn = burnMap.get(`${u.id}:${d}`) ?? 0;
      const max = maxEarnByUser.get(u.id) ?? 0;
      return {
        userId: u.id,
        userName: u.name,
        color: u.color,
        initial: u.initial,
        earn,
        burn,
        unlocked: unlockedSet.has(`${u.id}:${d}`),
        parentBlocked: blockedSet.has(`${u.id}:${d}`),
        density: view === 'month' ? (max > 0 ? earn / max : 0) : null,
      };
    });
    return {
      date: d,
      earn: users.reduce((sum, u) => sum + u.earn, 0),
      burn: users.reduce((sum, u) => sum + u.burn, 0),
      unlocked: users.some((u) => u.unlocked),
      parentBlocked: users.some((u) => u.parentBlocked),
      users,
    };
  });

  // Selected-day detail: unified items + breakdown + redemptions/bypasses/adjustments.
  const isParent = input.viewer.role === 'admin';
  const items = await listLineItemsForDay({
    ...(scope === 'all' ? {} : { userId: scopeUserIds[0] }),
    date,
    timezone,
    includeSourceDetails: isParent,
    includeUser: scope === 'all',
  });

  const breakdownMap = new Map<string, { userId: string; userName: string; workTypeName: string; credits: number; items: number }>();
  for (const item of items) {
    if (item.statusKey !== 'approved' && item.statusKey !== 'adjusted' && item.statusKey !== 'auto_credited') continue;
    const key = `${item.userId}:${item.workTypeName}`;
    const existing = breakdownMap.get(key);
    if (existing) {
      existing.credits += item.creditsAwarded;
      existing.items += 1;
    } else {
      breakdownMap.set(key, {
        userId: item.userId,
        userName: userById.get(item.userId)?.display_name ?? item.userName ?? 'Unknown',
        workTypeName: item.workTypeName,
        credits: item.creditsAwarded,
        items: 1,
      });
    }
  }
  const breakdown = [...breakdownMap.values()].sort((a, b) => b.credits - a.credits);

  const redemptionRows = await many<{
    user_id: string;
    display_name: string;
    package_name: string;
    credits_spent: number;
    status: string;
    starts_at: Date;
    ends_at: Date;
  }>(
    `SELECT r.user_id, u.display_name, ap.name AS package_name, r.credits_spent,
            r.status, r.starts_at, r.ends_at
     FROM access_redemptions r
     JOIN access_packages ap ON ap.id = r.package_id
     JOIN users u ON u.id = r.user_id
     WHERE r.user_id = ANY($1::uuid[])
       AND (r.created_at AT TIME ZONE $3)::date = $2::date
     ORDER BY r.created_at`,
    [scopeUserIds, date, timezone]
  );

  const bypassRows = await many<{
    id: string;
    reason: string;
    starts_at: Date;
    ends_at: Date | null;
    requested_by: string;
  }>(
    `SELECT DISTINCT mb.id, mb.reason, mb.starts_at, mb.ends_at, mb.created_at, u.display_name AS requested_by
     FROM manual_bypass mb
     JOIN users u ON u.id = mb.requested_by
     WHERE (mb.created_at AT TIME ZONE $3)::date = $2::date
       AND (
         mb.user_id = ANY($1::uuid[])
         OR EXISTS (SELECT 1 FROM devices d WHERE d.id = mb.device_id AND d.user_id = ANY($1::uuid[]))
         OR EXISTS (SELECT 1 FROM devices d WHERE d.group_id = mb.group_id AND d.user_id = ANY($1::uuid[]))
       )
     ORDER BY mb.created_at`,
    [scopeUserIds, date, timezone]
  );

  const adjustmentRows = await many<{
    user_id: string;
    display_name: string;
    delta: number;
    reason: string;
    created_at: Date;
  }>(
    `SELECT l.user_id, u.display_name, l.delta, l.reason, l.created_at
     FROM credit_ledger l
     JOIN users u ON u.id = l.user_id
     WHERE l.user_id = ANY($1::uuid[])
       AND l.submission_id IS NULL AND l.redemption_id IS NULL
       AND (l.created_at AT TIME ZONE $3)::date = $2::date
     ORDER BY l.created_at`,
    [scopeUserIds, date, timezone]
  );

  const selectedDay: CalendarSelectedDay = {
    date,
    earn: days.find((d) => d.date === date)?.earn ?? 0,
    burn: days.find((d) => d.date === date)?.burn ?? 0,
    users: scopeUsers.map((u) => {
      const dayUser = days.find((d) => d.date === date)?.users.find((x) => x.userId === u.id);
      return {
        userId: u.id,
        userName: u.name,
        color: u.color,
        initial: u.initial,
        earn: dayUser?.earn ?? 0,
        burn: dayUser?.burn ?? 0,
        unlocked: dayUser?.unlocked ?? false,
        parentBlocked: dayUser?.parentBlocked ?? false,
        density: dayUser?.density ?? null,
        streak: streaks.get(u.id) ?? 0,
      };
    }),
    items,
    breakdown,
    redemptions: redemptionRows.map((r) => ({
      userId: r.user_id,
      userName: r.display_name,
      packageName: r.package_name,
      creditsSpent: Number(r.credits_spent),
      status: r.status,
      startsAt: iso(r.starts_at) ?? '',
      endsAt: iso(r.ends_at) ?? '',
    })),
    bypasses: bypassRows.map((b) => ({
      id: b.id,
      reason: b.reason,
      startsAt: iso(b.starts_at) ?? '',
      endsAt: iso(b.ends_at),
      requestedBy: b.requested_by,
    })),
    adjustments: adjustmentRows.map((a) => ({
      userId: a.user_id,
      userName: a.display_name,
      delta: Number(a.delta),
      reason: a.reason,
      createdAt: iso(a.created_at) ?? '',
    })),
  };

  return {
    view,
    date,
    range: { from, to },
    today,
    timezone,
    viewing,
    users: scopeUsers,
    viewingOptions:
      input.viewer.role === 'admin'
        ? familyUsers.map((u) => ({ id: u.id, name: u.display_name }))
        : [],
    days,
    selectedDay,
  };
}
