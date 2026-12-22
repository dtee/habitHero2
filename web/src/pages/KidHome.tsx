import React, { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { getMe, logout } from '../api';

interface MeData {
  user: { displayName: string; role: string };
  balance: number;
  lifetime: { earned: number; spent: number };
  earnToday: Array<{
    name: string;
    unitLabel: string;
    creditPerUnit: number;
    cap: number | null;
    usedToday: number;
    remainingCredits: number | null;
  }>;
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
            <div key={item.name} className="flex justify-between items-center bg-gray-50 rounded-lg p-2">
              <div>
                <p className="text-sm font-medium">{item.name}</p>
                <p className="text-xs text-gray-500">
                  {item.cap !== null
                    ? `${item.usedToday} / ${item.cap} ${item.unitLabel}s used`
                    : `${item.usedToday} ${item.unitLabel}s done`}
                </p>
              </div>
              <div className="text-right">
                {item.remainingCredits !== null && item.remainingCredits > 0 ? (
                  <span className="text-sm text-green-600 font-medium">+{item.remainingCredits} credits left</span>
                ) : (
                  <span className="text-sm text-gray-400">Cap reached</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Quick Actions */}
      <div className="flex flex-wrap gap-2">
        <Link to="/earn" className="btn btn-primary flex-1 text-center">Check My Work</Link>
        <Link to="/store" className="btn btn-success flex-1 text-center">Redeem Credits</Link>
        <Link to="/history" className="btn btn-secondary flex-1 text-center">History</Link>
        <Link to="/accounts" className="btn btn-secondary flex-1 text-center">Linked Accounts</Link>
      </div>
    </div>
  );
}
