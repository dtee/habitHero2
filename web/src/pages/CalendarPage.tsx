import React, { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { getMe, getCalendarView } from '../api';
import AdminLayout from '../components/AdminLayout';
import WorkLineItem, { type UnifiedWorkItem } from '../components/WorkLineItem';

type View = 'day' | '3-4-days' | 'week' | 'month';

const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'day', label: 'Day' },
  { id: '3-4-days', label: '3–4 Days' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
];

interface CalendarUser {
  userId: string;
  userName: string;
  color: string;
  initial: string;
  earn: number;
  burn: number;
  unlocked: boolean;
  parentBlocked: boolean;
  density: number | null;
  streak?: number;
}

interface CalendarDay {
  date: string;
  earn: number;
  burn: number;
  unlocked: boolean;
  parentBlocked: boolean;
  users: CalendarUser[];
}

interface SelectedDay {
  date: string;
  earn: number;
  burn: number;
  users: CalendarUser[];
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

interface CalendarData {
  view: View;
  date: string;
  range: { from: string; to: string };
  today: string;
  timezone: string;
  viewing: { scope: string; userId?: string; userName?: string };
  users: Array<{ id: string; name: string; color: string; initial: string }>;
  viewingOptions: Array<{ id: string; name: string }>;
  days: CalendarDay[];
  selectedDay: SelectedDay;
}

function addDaysClient(dateOnly: string, days: number): string {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function shiftMonth(dateOnly: string, delta: number): string {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + delta);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

function formatDate(dateOnly: string, opts: Intl.DateTimeFormatOptions): string {
  return new Date(`${dateOnly}T00:00:00Z`).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    ...opts,
  });
}

function formatTime(iso: string, timezone?: string): string {
  try {
    return new Date(iso).toLocaleTimeString(undefined, {
      timeZone: timezone,
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return new Date(iso).toLocaleTimeString();
  }
}

function activeUsers(users: CalendarUser[]): CalendarUser[] {
  return users.filter((u) => u.earn > 0 || u.unlocked || u.parentBlocked);
}

function dayAriaLabel(day: CalendarDay): string {
  const active = activeUsers(day.users);
  if (active.length === 0) return `${day.date}: no activity`;
  return `${day.date}: ${active
    .map(
      (u) =>
        `${u.userName}: ${u.earn} credit${u.earn === 1 ? '' : 's'} earned${
          u.unlocked ? ', unlocked' : ''
        }${u.parentBlocked ? ', parent-blocked' : ''}`
    )
    .join('; ')}`;
}

/** Compact day marks: per-user initial + density, plus unlock/blocked icons. */
function DayMarkers({
  users,
  max = 3,
}: {
  users: CalendarUser[];
  max?: number;
}) {
  const active = activeUsers(users);
  if (active.length === 0) return null;
  const shown = active.slice(0, max);
  const overflow = active.length - shown.length;
  return (
    <span className="flex flex-wrap items-center justify-center gap-0.5">
      {shown.map((u) => (
        <span key={u.userId} className="inline-flex items-center gap-0.5" title={u.userName}>
          <span
            className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-[8px] font-bold text-white"
            style={{
              backgroundColor: u.color,
              opacity: 0.35 + 0.65 * (u.density ?? (u.earn > 0 ? 1 : 0)),
            }}
            aria-hidden="true"
          >
            {u.initial}
          </span>
          {u.unlocked && <span className="text-[9px]" aria-hidden="true">🔓</span>}
          {u.parentBlocked && <span className="text-[9px]" aria-hidden="true">⛔</span>}
        </span>
      ))}
      {overflow > 0 && (
        <span className="text-[9px] font-semibold text-gray-600" title={active.slice(max).map((u) => u.userName).join(', ')}>
          +{overflow}
        </span>
      )}
    </span>
  );
}

function DayDetail({
  data,
  selected,
  showAllUsers,
}: {
  data: CalendarData;
  selected: SelectedDay;
  showAllUsers: boolean;
}) {
  const totalActivity =
    selected.items.length +
    selected.redemptions.length +
    selected.bypasses.length +
    selected.adjustments.length;

  return (
    <div className="card" aria-live="polite">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
        <h2 className="text-lg font-bold">
          {formatDate(selected.date, { weekday: 'long', month: 'long', day: 'numeric' })}
        </h2>
        <p className="text-sm text-gray-500">
          Earn {selected.earn} · Burn {selected.burn}
        </p>
      </div>

      {totalActivity === 0 && (
        <p className="text-sm text-gray-500">No work, unlocks or adjustments recorded on this day.</p>
      )}

      {/* Per-user sections (grouped by user when All users) */}
      {selected.users.map((u) => {
        const userItems = selected.items.filter((i) => i.userId === u.userId);
        const userBreakdown = selected.breakdown.filter((b) => b.userId === u.userId);
        const userRedemptions = selected.redemptions.filter((r) => r.userId === u.userId);
        const userAdjustments = selected.adjustments.filter((a) => a.userId === u.userId);
        if (
          showAllUsers &&
          userItems.length === 0 &&
          userBreakdown.length === 0 &&
          userRedemptions.length === 0 &&
          userAdjustments.length === 0
        ) {
          return null;
        }
        return (
          <section key={u.userId} className="mb-4 border-t pt-3 first:border-t-0 first:pt-0">
            {showAllUsers && (
              <div className="flex items-center gap-2 mb-2">
                <span
                  className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white"
                  style={{ backgroundColor: u.color }}
                >
                  {u.initial}
                </span>
                <h3 className="font-semibold text-sm">{u.userName}</h3>
              </div>
            )}
            <div className="flex flex-wrap gap-1.5 mb-2 text-[11px]">
              <span className="px-2 py-0.5 rounded bg-green-50 text-green-700">Earn {u.earn}</span>
              <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-700">Burn {u.burn}</span>
              <span className="px-2 py-0.5 rounded bg-gray-100 text-gray-700">
                Streak {u.streak ?? 0} day{(u.streak ?? 0) === 1 ? '' : 's'}
              </span>
              {u.unlocked && <span className="px-2 py-0.5 rounded bg-yellow-50 text-yellow-800">🔓 Unlocked</span>}
              {u.parentBlocked && <span className="px-2 py-0.5 rounded bg-red-50 text-red-700">⛔ Parent-blocked</span>}
            </div>

            {userBreakdown.length > 0 && (
              <div className="mb-2">
                <h4 className="text-xs font-semibold text-gray-600 mb-1">Credits earned by work type</h4>
                <div className="space-y-1">
                  {userBreakdown.map((b) => (
                    <div key={`${b.userId}-${b.workTypeName}`} className="flex justify-between text-sm bg-gray-50 rounded p-1.5">
                      <span className="min-w-0 truncate">{b.workTypeName}</span>
                      <span className="font-medium text-green-700 shrink-0">+{b.credits}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {userItems.length > 0 && (
              <div className="mb-2">
                <h4 className="text-xs font-semibold text-gray-600 mb-1">Work line items</h4>
                <div className="space-y-2">
                  {userItems.map((item) => (
                    <WorkLineItem key={item.id} item={item} timezone={data.timezone} />
                  ))}
                </div>
              </div>
            )}

            {userRedemptions.length > 0 && (
              <div className="mb-2">
                <h4 className="text-xs font-semibold text-gray-600 mb-1">Internet unlocks</h4>
                <div className="space-y-1">
                  {userRedemptions.map((r, i) => (
                    <div key={i} className="flex justify-between gap-2 text-sm bg-gray-50 rounded p-1.5">
                      <span className="min-w-0 truncate">
                        {showAllUsers ? `${r.userName}: ` : ''}
                        {r.packageName} ({r.status})
                      </span>
                      <span className="text-blue-700 shrink-0">-{r.creditsSpent} cr</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {userAdjustments.length > 0 && (
              <div className="mb-2">
                <h4 className="text-xs font-semibold text-gray-600 mb-1">Parent adjustments</h4>
                <div className="space-y-1">
                  {userAdjustments.map((a, i) => (
                    <div key={i} className="flex justify-between gap-2 text-sm bg-gray-50 rounded p-1.5">
                      <span className="min-w-0 truncate">{a.reason}</span>
                      <span className={a.delta >= 0 ? 'text-green-700' : 'text-red-600'}>
                        {a.delta >= 0 ? '+' : ''}
                        {a.delta}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        );
      })}

      {selected.bypasses.length > 0 && (
        <div className="mt-2 border-t pt-3">
          <h3 className="text-xs font-semibold text-yellow-700 mb-1">Emergency unblocks</h3>
          <div className="space-y-1">
            {selected.bypasses.map((b) => (
              <div key={b.id} className="flex flex-wrap justify-between gap-2 text-sm bg-yellow-50 rounded p-1.5">
                <span className="min-w-0 break-words">
                  {b.reason} by {b.requestedBy}
                </span>
                <span className="text-xs text-gray-600 shrink-0">
                  {formatTime(b.startsAt, data.timezone)} –{' '}
                  {b.endsAt ? formatTime(b.endsAt, data.timezone) : 'forever'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function CalendarInner({ me }: { me: any }) {
  const isAdmin = me?.user?.role === 'admin';
  const viewerId = me?.user?.id ?? '';
  const [searchParams, setSearchParams] = useSearchParams();
  const storageKey = `habithero.calendar.view.${viewerId}`;

  const initialView = ((): View => {
    const q = searchParams.get('view');
    if (q && VIEWS.some((v) => v.id === q)) return q as View;
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved && VIEWS.some((v) => v.id === saved)) return saved as View;
    } catch {
      /* storage unavailable */
    }
    return 'day';
  })();

  const [view, setView] = useState<View>(initialView);
  const [date, setDate] = useState<string>(
    searchParams.get('date') || me.today || addDaysClient(new Date().toISOString().slice(0, 10), 0)
  );
  const [viewingUserId, setViewingUserId] = useState<string>(
    isAdmin ? searchParams.get('userId') ?? '' : ''
  );
  const [data, setData] = useState<CalendarData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isMd, setIsMd] = useState<boolean>(
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 768px)').matches : true
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = () => setIsMd(mq.matches);
    mq.addEventListener('change', onChange);
    onChange();
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Reflect view/date/viewing in the URL (refresh/back keeps context).
  useEffect(() => {
    const q = new URLSearchParams();
    q.set('view', view);
    if (date) q.set('date', date);
    if (isAdmin && viewingUserId) q.set('userId', viewingUserId);
    setSearchParams(q, { replace: true });
  }, [view, date, viewingUserId, isAdmin, setSearchParams]);

  const daysCount = isMd ? 4 : 3;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    getCalendarView({
      view,
      date,
      userId: isAdmin && viewingUserId ? viewingUserId : undefined,
      days: view === '3-4-days' ? daysCount : undefined,
    })
      .then((res: CalendarData) => {
        if (cancelled) return;
        setData(res);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setError(err.message ?? 'Could not load calendar');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [view, date, viewingUserId, daysCount, isAdmin, reloadNonce]);

  const changeView = (next: View) => {
    setView(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      /* ignore */
    }
  };

  const step = (direction: 1 | -1) => {
    if (view === 'day') setDate((d) => addDaysClient(d, direction));
    else if (view === '3-4-days') setDate((d) => addDaysClient(d, direction * daysCount));
    else if (view === 'week') setDate((d) => addDaysClient(d, direction * 7));
    else setDate((d) => shiftMonth(d, direction));
  };

  const goToday = () => {
    setDate(data?.today ?? me.today ?? new Date().toISOString().slice(0, 10));
  };

  const selected = data?.selectedDay;
  const selectedDate = selected?.date ?? date;

  const weekSummary = useMemo(() => {
    if (!data) return null;
    const days = data.days;
    const earn = days.reduce((sum, d) => sum + d.earn, 0);
    const burn = days.reduce((sum, d) => sum + d.burn, 0);
    const perUser = data.selectedDay.users.map((u) => ({
      userId: u.userId,
      userName: u.userName,
      color: u.color,
      initial: u.initial,
      earn: days.reduce(
        (sum, d) => sum + (d.users.find((x) => x.userId === u.userId)?.earn ?? 0),
        0
      ),
      burn: days.reduce(
        (sum, d) => sum + (d.users.find((x) => x.userId === u.userId)?.burn ?? 0),
        0
      ),
      streak: u.streak ?? 0,
    }));
    return { earn, burn, perUser };
  }, [data]);

  // Month grid cells (Monday start), padded with null cells.
  const monthCells = useMemo(() => {
    if (!data || view !== 'month') return [];
    const byDate = new Map(data.days.map((d) => [d.date, d]));
    const first = data.range.from;
    const dow = new Date(`${first}T00:00:00Z`).getUTCDay(); // 0=Sun
    const offset = (dow + 6) % 7;
    const cells: Array<CalendarDay | null> = [];
    for (let i = 0; i < offset; i++) cells.push(null);
    for (const d of data.days) cells.push(byDate.get(d.date) ?? null);
    while (cells.length % 7 !== 0) cells.push(null);
    return cells;
  }, [data, view]);

  const allUsers = data?.viewing.scope === 'all';

  return (
    <div className={`max-w-4xl mx-auto p-4 space-y-4 w-full min-w-0 ${isAdmin ? '' : 'pb-8'}`}>
      {!isAdmin && (
        <div className="flex items-center justify-between gap-2">
          <Link to="/" className="text-sm text-blue-600">← Home</Link>
          <div className="flex gap-3 text-sm">
            <Link to="/earn" className="text-blue-600">Credits → Earn</Link>
            <Link to="/store" className="text-blue-600">Redeem</Link>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-bold">Calendar</h1>
        {loading && <span className="text-xs text-gray-500">Loading…</span>}
      </div>

      {/* View switcher — wraps / compact grid, no horizontal scrolling */}
      <div role="tablist" aria-label="Calendar view" className="grid grid-cols-2 sm:grid-cols-4 gap-1">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            role="tab"
            aria-selected={view === v.id}
            onClick={() => changeView(v.id)}
            className={`min-h-[44px] rounded-lg px-2 py-2 text-sm font-medium border ${
              view === v.id
                ? 'bg-blue-600 text-white border-blue-600'
                : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
            }`}
          >
            {v.label}
          </button>
        ))}
      </div>

      {/* Date navigation + parent Viewing control */}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => step(-1)} className="btn btn-secondary min-h-[44px]" aria-label="Previous period">
          ← Prev
        </button>
        <button type="button" onClick={goToday} className="btn btn-secondary min-h-[44px]">
          Today
        </button>
        <button type="button" onClick={() => step(1)} className="btn btn-secondary min-h-[44px]" aria-label="Next period">
          Next →
        </button>
        <span className="text-xs text-gray-500">
          {data
            ? data.view === 'day'
              ? formatDate(selectedDate, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
              : `${formatDate(data.range.from, { month: 'short', day: 'numeric' })} – ${formatDate(data.range.to, { month: 'short', day: 'numeric', year: 'numeric' })}`
            : ''}
        </span>
        {isAdmin && (
          <label className="flex items-center gap-2 text-sm ml-auto">
            <span className="text-gray-600">Viewing</span>
            <select
              value={viewingUserId || 'all'}
              onChange={(e) => setViewingUserId(e.target.value === 'all' ? '' : e.target.value)}
              className="border rounded-lg px-2 py-1.5 min-h-[44px]"
            >
              <option value="all">All users</option>
              {(data?.viewingOptions ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {error && (
        <div className="card border-red-200 bg-red-50">
          <p className="text-sm text-red-700">{error}</p>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="btn btn-secondary text-xs mt-2"
          >
            Retry
          </button>
        </div>
      )}

      {data && !error && (
        <>
          {/* 3–4 Days grid: 3 columns on phones, 4 at md+ */}
          {view === '3-4-days' && (
            <div className="card">
              <div className="grid grid-cols-3 md:grid-cols-4 gap-1">
                {data.days.map((d) => (
                  <button
                    key={d.date}
                    type="button"
                    onClick={() => setDate(d.date)}
                    aria-pressed={d.date === selectedDate}
                    aria-label={dayAriaLabel(d)}
                    className={`min-h-[64px] rounded-lg border p-1.5 text-center min-w-0 ${
                      d.date === selectedDate
                        ? 'border-blue-600 bg-blue-50'
                        : 'border-gray-200 bg-white hover:bg-gray-50'
                    }`}
                  >
                    <span className="block text-[11px] font-medium text-gray-700">
                      {formatDate(d.date, { weekday: 'short', day: 'numeric' })}
                    </span>
                    <span className="block text-[11px] text-green-700">+{d.earn}</span>
                    <DayMarkers users={d.users} />
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Week: summary + seven-day strip */}
          {view === 'week' && (
            <div className="card space-y-3">
              {allUsers ? (
                <>
                  <div className="flex flex-wrap gap-2 text-sm">
                    <span className="px-2 py-1 rounded bg-green-50 text-green-700">Earn {weekSummary?.earn ?? 0}</span>
                    <span className="px-2 py-1 rounded bg-blue-50 text-blue-700">Burn {weekSummary?.burn ?? 0}</span>
                    <span className="text-xs text-gray-500 self-center">Household totals · per-user streaks below</span>
                  </div>
                  <div className="space-y-1">
                    {weekSummary?.perUser.map((u) => (
                      <div key={u.userId} className="flex flex-wrap items-center gap-2 text-xs bg-gray-50 rounded p-1.5">
                        <span
                          className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white"
                          style={{ backgroundColor: u.color }}
                        >
                          {u.initial}
                        </span>
                        <span className="font-medium">{u.userName}</span>
                        <span className="text-green-700">Earn {u.earn}</span>
                        <span className="text-blue-700">Burn {u.burn}</span>
                        <span className="text-gray-700">Streak {u.streak}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="flex flex-wrap gap-2 text-sm">
                  <span className="px-2 py-1 rounded bg-green-50 text-green-700">Earn {weekSummary?.earn ?? 0}</span>
                  <span className="px-2 py-1 rounded bg-blue-50 text-blue-700">Burn {weekSummary?.burn ?? 0}</span>
                  <span className="px-2 py-1 rounded bg-gray-100 text-gray-700">
                    Streak {selected?.users[0]?.streak ?? 0} day{(selected?.users[0]?.streak ?? 0) === 1 ? '' : 's'}
                  </span>
                </div>
              )}
              <div className="grid grid-cols-7 gap-1">
                {data.days.map((d) => (
                  <button
                    key={d.date}
                    type="button"
                    onClick={() => setDate(d.date)}
                    aria-pressed={d.date === selectedDate}
                    aria-label={dayAriaLabel(d)}
                    className={`min-h-[56px] rounded-lg border p-1 text-center min-w-0 ${
                      d.date === selectedDate
                        ? 'border-blue-600 bg-blue-50'
                        : 'border-gray-200 bg-white hover:bg-gray-50'
                    }`}
                  >
                    <span className="block text-[10px] text-gray-500">
                      {formatDate(d.date, { weekday: 'narrow' })}
                    </span>
                    <span className="block text-[11px] font-medium">{formatDate(d.date, { day: 'numeric' })}</span>
                    <span className="block text-[9px] text-green-700">+{d.earn}</span>
                    <DayMarkers users={d.users} max={1} />
                  </button>
                ))}
              </div>
              {allUsers && (
                <p className="text-[11px] text-gray-500">
                  Streak is per user and ends on the selected day ({formatDate(selectedDate, { month: 'short', day: 'numeric' })}).
                </p>
              )}
            </div>
          )}

          {/* Month: grid with markers only, no line-item text in cells */}
          {view === 'month' && (
            <div className="card">
              <div className="grid grid-cols-7 gap-1 mb-1">
                {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((w) => (
                  <span key={w} className="text-[10px] text-gray-500 text-center">
                    {w}
                  </span>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-1">
                {monthCells.map((d, idx) =>
                  d === null ? (
                    <div key={`empty-${idx}`} className="min-h-[44px] rounded-lg bg-gray-50/60" aria-hidden="true" />
                  ) : (
                    <button
                      key={d.date}
                      type="button"
                      onClick={() => setDate(d.date)}
                      aria-pressed={d.date === selectedDate}
                      aria-label={dayAriaLabel(d)}
                      className={`min-h-[52px] w-full min-w-0 rounded-lg border p-1 text-center ${
                        d.date === selectedDate
                          ? 'border-blue-600 bg-blue-50'
                          : 'border-gray-200 bg-white hover:bg-gray-50'
                      }`}
                    >
                      <span className="block text-[11px] font-medium">{formatDate(d.date, { day: 'numeric' })}</span>
                      <DayMarkers users={d.users} max={3} />
                    </button>
                  )
                )}
              </div>

              {/* Legend */}
              <div className="mt-3 text-[11px] text-gray-600 space-y-1">
                {allUsers && (
                  <div className="flex flex-wrap gap-2">
                    {data.users.map((u) => (
                      <span key={u.id} className="inline-flex items-center gap-1">
                        <span
                          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[8px] font-bold text-white"
                          style={{ backgroundColor: u.color }}
                        >
                          {u.initial}
                        </span>
                        {u.name}
                      </span>
                    ))}
                  </div>
                )}
                <p>
                  Initials mark each user; a darker filled circle means more credits earned (relative to that
                  user's busiest day this month). 🔓 = unlocked, ⛔ = parent-blocked, +N = more users. Tap a day
                  for details.
                </p>
              </div>
            </div>
          )}

          {/* Week grid is inside its card; 3–4 grid too. Day has no grid. */}

          {/* Selected-day detail (all views) */}
          {selected && (
            <DayDetail
              data={data}
              selected={selected}
              showAllUsers={allUsers}
            />
          )}
        </>
      )}
    </div>
  );
}

export default function CalendarPage() {
  const [me, setMe] = useState<any>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    getMe().then(setMe).catch((err: any) => setError(err.message));
  }, []);

  if (error) return <div className="p-4 text-red-600">{error}</div>;
  if (!me) return <div className="p-4">Loading...</div>;

  if (me.user?.role === 'admin') {
    return (
      <AdminLayout>
        <CalendarInner me={me} />
      </AdminLayout>
    );
  }
  return <CalendarInner me={me} />;
}
