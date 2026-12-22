import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getMe, runAutoCheck, cancelSubmission } from '../api';
import LogWorkSheet, { type LogWorkInitial } from '../components/LogWorkSheet';
import WorkLineItem, { type UnifiedWorkItem } from '../components/WorkLineItem';

interface RunSummary {
  status: string;
  creditsAwarded: number;
  newItems: number;
  creditedItems: number;
  reviewItems: number;
  zeroCreditItems: number;
  accounts: any[];
  error?: string;
}

function formatWhen(iso: string | null, timezone?: string): string {
  if (!iso) return 'Not synced yet';
  try {
    return new Date(iso).toLocaleString(undefined, {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return new Date(iso).toLocaleString();
  }
}

export default function KidEarn() {
  const [data, setData] = useState<any>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetMode, setSheetMode] = useState<'create' | 'edit'>('create');
  const [sheetInitial, setSheetInitial] = useState<LogWorkInitial | undefined>(undefined);
  const [autoChecking, setAutoChecking] = useState(false);
  const [autoRun, setAutoRun] = useState<RunSummary | null>(null);
  const [message, setMessage] = useState('');

  const refresh = async () => {
    try {
      setData(await getMe());
    } catch (err) {
      console.error(err);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const linkedSources: Array<{ provider: string; label: string; lastSyncedAt: string | null }> =
    Array.isArray(data?.linkedSources) ? data.linkedSources : [];
  const hasLinkedAccounts = linkedSources.length > 0;

  const openCreate = () => {
    setSheetMode('create');
    setSheetInitial(undefined);
    setSheetOpen(true);
  };
  const openEdit = (item: UnifiedWorkItem) => {
    setSheetMode('edit');
    setSheetInitial({
      id: item.id,
      workTypeId: item.workTypeId,
      units: item.quantity,
      note: item.userNote ?? '',
      workDate: item.workDate,
    });
    setSheetOpen(true);
  };
  const openResubmit = (item: UnifiedWorkItem) => {
    setSheetMode('create');
    setSheetInitial({
      workTypeId: item.workTypeId,
      units: item.quantity,
      note: item.userNote ?? '',
      workDate: item.workDate,
    });
    setSheetOpen(true);
  };
  const handleCancel = async (item: UnifiedWorkItem) => {
    if (!window.confirm(`Cancel this ${item.workTypeName} entry? It will leave the queue and release its daily units.`)) {
      return;
    }
    try {
      await cancelSubmission(item.id);
      setMessage('Pending item cancelled.');
      await refresh();
    } catch (err: any) {
      setMessage(err.message);
      await refresh();
    }
  };

  const handleAutoCheck = async () => {
    if (!hasLinkedAccounts || autoChecking) return;
    setAutoChecking(true);
    setAutoRun(null);
    try {
      const res = await runAutoCheck();
      setAutoRun({
        status: res.status,
        creditsAwarded: Number(res.creditsAwarded ?? 0),
        newItems: Number(res.newItems ?? 0),
        creditedItems: Number(res.creditedItems ?? 0),
        reviewItems: Number(res.reviewItems ?? 0),
        zeroCreditItems: Number(res.zeroCreditItems ?? 0),
        accounts: Array.isArray(res.accounts) ? res.accounts : [],
        error: res.error,
      });
      await refresh();
    } catch (err: any) {
      setAutoRun({
        status: 'FAILED',
        creditsAwarded: 0,
        newItems: 0,
        creditedItems: 0,
        reviewItems: 0,
        zeroCreditItems: 0,
        accounts: [],
        error: err.message || 'Check failed',
      });
    } finally {
      setAutoChecking(false);
    }
  };

  if (!data) return <div className="p-4">Loading...</div>;

  const workTypes = (data.earnToday ?? []) as any[];
  const sorted = [...workTypes].sort((a, b) => b.creditPerUnit - a.creditPerUnit);
  const todayItems: UnifiedWorkItem[] = Array.isArray(data.todayItems) ? data.todayItems : [];

  const errorAccounts = (autoRun?.accounts ?? []).filter((a) => a.status === 'error');
  const okAccounts = (autoRun?.accounts ?? []).filter((a) => a.status === 'ok');
  const totalFailure = autoRun?.status === 'FAILED' && okAccounts.length === 0;

  return (
    <div className="max-w-2xl mx-auto p-4 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">Credits → Earn</h1>
        <Link to="/calendar" className="text-sm text-blue-600">Calendar</Link>
      </div>

      {/* Log work + Check my work */}
      <div className="card space-y-3">
        <button onClick={openCreate} className="btn btn-success w-full">
          Log work
        </button>

        <div>
          <button
            onClick={handleAutoCheck}
            disabled={autoChecking || !hasLinkedAccounts}
            className="btn btn-primary w-full"
          >
            {autoChecking ? 'Checking linked accounts…' : '⚡ Check my work'}
          </button>
          {!hasLinkedAccounts && (
            <p className="text-sm text-gray-600 mt-2">
              No linked accounts yet.{' '}
              <Link to="/accounts" className="text-blue-600 underline">
                Add one in Accounts
              </Link>{' '}
              before checking automatically.
            </p>
          )}
          {linkedSources.length > 0 && (
            <ul className="mt-2 space-y-1">
              {linkedSources.map((src) => (
                <li key={src.provider} className="text-xs text-gray-500">
                  {src.label}: Last synced {formatWhen(src.lastSyncedAt, data.timezone)}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Check my work result summary */}
        {autoRun && (
          <div
            className={`rounded-lg p-3 text-sm ${
              totalFailure ? 'bg-red-50 border border-red-200' : 'bg-blue-50 border border-blue-100'
            }`}
          >
            {autoChecking ? null : totalFailure ? (
              <div className="space-y-2">
                <p className="font-medium text-red-700">
                  Couldn't check automatically right now{autoRun.error ? ` — ${autoRun.error}` : ''}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button onClick={handleAutoCheck} className="btn btn-secondary text-xs py-1">
                    Retry
                  </button>
                  <button onClick={openCreate} className="btn btn-secondary text-xs py-1">
                    Log work instead
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                {autoRun.creditedItems > 0 && (
                  <p className="font-medium text-green-700">
                    {autoRun.creditedItems} new item{autoRun.creditedItems === 1 ? '' : 's'} credited · +
                    {autoRun.creditsAwarded} credits
                  </p>
                )}
                {autoRun.reviewItems > 0 && (
                  <p className="font-medium text-yellow-700">
                    {autoRun.reviewItems} new item{autoRun.reviewItems === 1 ? '' : 's'} sent for parent review
                  </p>
                )}
                {autoRun.zeroCreditItems > 0 && (
                  <p className="font-medium text-gray-700">
                    {autoRun.zeroCreditItems} new item{autoRun.zeroCreditItems === 1 ? '' : 's'} recorded · 0 credits added
                    {autoRun.accounts.some((a) =>
                      (a.work ?? []).some((w: any) => w.zeroCreditReason)
                    )
                      ? ' (daily limit reached)'
                      : ''}
                  </p>
                )}
                {autoRun.newItems === 0 &&
                  (errorAccounts.length === 0 ? (
                    <p className="text-gray-600">No new activity found.</p>
                  ) : (
                    <p className="text-gray-600">No new activity found on the successful sources.</p>
                  ))}
              </div>
            )}

            {errorAccounts.length > 0 && (
              <ul className="mt-2 space-y-1">
                {errorAccounts.map((a, i) => (
                  <li key={i} className="text-xs text-red-700">
                    {a.provider}
                    {a.label ? ` (${a.label})` : ''}: {a.error ?? 'check failed'}
                  </li>
                ))}
              </ul>
            )}
            {autoRun.status === 'PARTIAL' && errorAccounts.length > 0 && (
              <p className="text-xs text-gray-600 mt-1">
                Successful sources above were saved. You can retry the failed ones.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Today's work */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Today's work</h2>
        {todayItems.length === 0 ? (
          <p className="text-sm text-gray-500">Nothing logged today yet.</p>
        ) : (
          <div className="space-y-2">
            {todayItems.map((item) => (
              <WorkLineItem
                key={item.id}
                item={item}
                timezone={data.timezone}
                onEdit={openEdit}
                onCancel={handleCancel}
                onResubmit={openResubmit}
              />
            ))}
          </div>
        )}
      </div>

      {message && (
        <div className="card"><p className="text-sm font-medium">{message}</p></div>
      )}

      {/* Catalog */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Work Catalog</h2>
        <div className="space-y-2">
          {sorted.map((item, idx) => (
            <div key={item.id} className="bg-gray-50 rounded-lg p-3">
              <div className="flex justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium">
                    {item.name}
                    {idx === 0 && <span className="ml-2 text-xs bg-yellow-100 text-yellow-800 px-2 py-0.5 rounded">Top Earner</span>}
                  </p>
                  <p className="text-xs text-gray-500">
                    {item.creditPerUnit} credit{item.creditPerUnit !== 1 ? 's' : ''} per {item.unitLabel}
                    {item.capMode === 'hard_cap' && item.cap !== null && ` · ${item.usedToday}/${item.cap} used today`}
                    {item.capMode === 'soft_review' && ` · parent review after ${item.reviewAfter ?? item.cap} today`}
                    {item.capMode === 'uncapped' && ' · No daily limit'}
                  </p>
                </div>
                {item.capMode === 'hard_cap' && item.remainingCredits !== null && item.remainingCredits > 0 && (
                  <span className="text-sm text-green-600 font-medium shrink-0">+{item.remainingCredits}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <LogWorkSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        onDone={async (msg) => {
          setMessage(msg ?? 'Saved.');
          await refresh();
        }}
        me={data}
        mode={sheetMode}
        initial={sheetInitial}
      />
    </div>
  );
}
