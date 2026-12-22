import React, { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { getMe, logout, cancelSubmission } from '../api';
import LogWorkSheet, { type LogWorkInitial } from '../components/LogWorkSheet';
import WorkLineItem, { type UnifiedWorkItem } from '../components/WorkLineItem';

interface MeData {
  user: { displayName: string; role: string };
  balance: number;
  lifetime: { earned: number; spent: number };
  earnToday: Array<{
    id: string;
    name: string;
    unitLabel: string;
    creditPerUnit: number;
    capMode: 'hard_cap' | 'uncapped' | 'soft_review';
    verificationMode: string;
    cap: number | null;
    reviewAfter: number | null;
    usedToday: number;
    remainingUnits: number | null;
    remainingCredits: number | null;
  }>;
  today: string;
  timezone: string;
  backdating: { enabledDays: number };
  recentItems: UnifiedWorkItem[];
  activePass: { packageName: string; startsAt: string; endsAt: string } | null;
  activeBypass: { endsAt: string | null; reason: string } | null;
}

function formatCountdown(endsAt: string): string {
  const now = new Date();
  const end = new Date(endsAt);
  const diff = end.getTime() - now.getTime();
  if (diff <= 0) return 'expired';
  const mins = Math.floor(diff / 60000);
  const secs = Math.floor((diff % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

export default function KidHome() {
  const [data, setData] = useState<MeData | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetMode, setSheetMode] = useState<'create' | 'edit'>('create');
  const [sheetInitial, setSheetInitial] = useState<LogWorkInitial | undefined>(undefined);

  const refresh = async () => {
    try {
      setData(await getMe());
    } catch (err: any) {
      setError(err.message);
    }
  };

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
    if (!window.confirm(`Cancel this ${item.workTypeName} entry? This releases its daily units and moves no credits.`)) {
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

  const handleLogout = async () => {
    try {
      await logout();
    } catch {
      /* ignore — session is gone either way */
    }
    window.location.assign('/');
  };

  useEffect(() => {
    const fetch = async () => {
      try {
        const res = await getMe();
        setData(res);
      } catch (err: any) {
        setError(err.message);
      }
    };
    fetch();
    const interval = setInterval(fetch, 30000); // refresh every 30s
    return () => clearInterval(interval);
  }, []);

  if (error) return <div className="p-4 text-red-600">{error}</div>;
  if (!data) return <div className="p-4">Loading...</div>;

  // Admins never check work or redeem credits: send them to the admin console.
  if (data.user.role === 'admin') return <Navigate to="/admin" replace />;

  const isUnlocked = !!data.activePass && new Date(data.activePass.endsAt) > new Date();
  const isBypassed =
    !!data.activeBypass &&
    (!data.activeBypass.endsAt || new Date(data.activeBypass.endsAt) > new Date());

  return (
    <div className="max-w-2xl mx-auto p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-lg font-bold text-gray-800">Habit Hero</p>
          <p className="text-xs text-gray-500">Hi, {data.user.displayName}</p>
        </div>
        <button onClick={handleLogout} className="btn btn-secondary text-sm">Log out</button>
      </div>
      {/* Internet Status Banner */}
      <div className={`card ${isUnlocked || isBypassed ? 'border-green-400 bg-green-50' : 'border-red-400 bg-red-50'}`}>
        {isUnlocked ? (
          <div>
            <p className="text-lg font-bold text-green-700">Internet Unlocked 🎉</p>
            <p className="text-sm text-green-600">
              {data.activePass!.packageName} — {formatCountdown(data.activePass!.endsAt)} remaining
            </p>
          </div>
        ) : isBypassed ? (
          <div>
            <p className="text-lg font-bold text-yellow-700">Internet Unlocked (Emergency)</p>
            <p className="text-sm text-yellow-600">
              {data.activeBypass!.reason} —{' '}
              {data.activeBypass!.endsAt
                ? `${formatCountdown(data.activeBypass!.endsAt)} remaining`
                : 'unlimited (emergency unlock)'}
            </p>
          </div>
        ) : (
          <div>
            <p className="text-lg font-bold text-red-700">Blackout Mode 🔒</p>
            <p className="text-sm text-red-600">Study sites are open. Earn credits to unlock internet!</p>
          </div>
        )}
      </div>

      {/* Balance Card */}
      <div className="card">
        <div className="flex justify-between items-center">
          <div>
            <p className="text-3xl font-bold text-blue-600">{data.balance}</p>
            <p className="text-sm text-gray-500">Available Credits</p>
          </div>
          <div className="text-right">
            <p className="text-sm text-gray-600">Lifetime Earned: {data.lifetime.earned}</p>
            <p className="text-sm text-gray-600">Lifetime Spent: {data.lifetime.spent}</p>
          </div>
        </div>
      </div>

      {/* Earn Today Strip */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Earn Today</h2>
        <div className="space-y-2">
          {data.earnToday.map((item) => (
            <div key={item.id} className="flex justify-between items-center gap-2 bg-gray-50 rounded-lg p-2">
              <div className="min-w-0">
                <p className="text-sm font-medium">{item.name}</p>
                {item.capMode === 'hard_cap' ? (
                  <p className="text-xs text-gray-500">
                    {item.usedToday} / {item.cap} {item.unitLabel}s used
                  </p>
                ) : item.capMode === 'soft_review' ? (
                  <p className="text-xs text-orange-600">
                    {item.usedToday} used · parent review after {item.reviewAfter ?? item.cap} {item.unitLabel}s
                  </p>
                ) : (
                  <p className="text-xs text-gray-500">
                    {item.usedToday} {item.unitLabel}s done · No daily limit
                  </p>
                )}
              </div>
              <div className="text-right shrink-0">
                {item.capMode === 'hard_cap' ? (
                  item.remainingCredits !== null && item.remainingCredits > 0 ? (
                    <span className="text-sm text-green-600 font-medium">+{item.remainingCredits} credits left</span>
                  ) : (
                    <span className="text-sm text-gray-400">Cap reached</span>
                  )
                ) : item.capMode === 'soft_review' ? (
                  <span className="text-xs text-orange-600">No hard limit</span>
                ) : (
                  <span className="text-xs text-gray-500">No daily limit</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Recent work — unified manual + automated line items */}
      <div className="card">
        <div className="flex justify-between items-center mb-2">
          <h2 className="text-lg font-bold">Recent work</h2>
          <Link to="/calendar" className="text-sm text-blue-600">Open Calendar</Link>
        </div>
        {data.recentItems.length === 0 ? (
          <p className="text-sm text-gray-500">No work logged yet. Tap Log work to start.</p>
        ) : (
          <div className="space-y-2">
            {data.recentItems.map((item) => (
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

      {/* Quick Actions */}
      <div className="flex flex-wrap gap-2">
        <button onClick={openCreate} className="btn btn-success flex-1 text-center">Log work</button>
        <Link to="/earn" className="btn btn-primary flex-1 text-center">Check My Work</Link>
        <Link to="/store" className="btn btn-success flex-1 text-center">Redeem Credits</Link>
        <Link to="/calendar" className="btn btn-secondary flex-1 text-center">Calendar</Link>
        <Link to="/accounts" className="btn btn-secondary flex-1 text-center">Linked Accounts</Link>
      </div>

      <LogWorkSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        onDone={async (msg) => {
          setMessage(msg ?? 'Work logged.');
          await refresh();
        }}
        me={data}
        mode={sheetMode}
        initial={sheetInitial}
      />
    </div>
  );
}
