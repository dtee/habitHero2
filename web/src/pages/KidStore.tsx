import React, { useEffect, useState } from 'react';
import { getPackages, redeem, getMe } from '../api';

export default function KidStore() {
  const [packages, setPackages] = useState<any[]>([]);
  const [balance, setBalance] = useState(0);
  const [locked, setLocked] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmData, setConfirmData] = useState<any>(null);
  const [redeeming, setRedeeming] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const fetch = async () => {
      try {
        const res = await getPackages();
        setPackages(res.packages);
        setBalance(res.balance);
        setLocked(res.lockedByActivePass);
      } catch (err: any) {
        setMessage(err.message);
      }
    };
    fetch();
  }, []);

  const handleRedeem = async (pkg: any) => {
    setRedeeming(true);
    try {
      const res = await redeem(pkg.id);
      setMessage(`Internet unlocked! ${res.packageName} — relocks at ${new Date(res.endsAt).toLocaleTimeString()}`);
      setConfirming(null);
      setConfirmData(null);
      const me = await getMe();
      setBalance(me.balance);
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setRedeeming(false);
    }
  };

  const formatTime = (time: string | null) => {
    if (!time) return null;
    return time.slice(0, 5); // HH:MM
  };

  return (
    <div className="max-w-2xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Redeem Credits</h1>

      {locked && (
        <div className="card border-yellow-400 bg-yellow-50">
          <p className="text-sm font-medium text-yellow-700">
            Internet unlock already in progress — finish it first!
          </p>
        </div>
      )}

      <div className="card">
        <p className="text-sm text-gray-600">Balance: <span className="font-bold text-blue-600">{balance}</span> credits</p>
      </div>

      <div className="space-y-3">
        {packages.map((pkg) => {
          const fits = pkg.credit_cost <= balance;
          const isFixed = pkg.window_start !== null;
          return (
            <div key={pkg.id} className={`card ${!fits || locked ? 'opacity-50' : ''}`}>
              <div className="flex justify-between items-start">
                <div>
                  <p className="font-bold">{pkg.name}</p>
                  <p className="text-sm text-gray-500">
                    {isFixed
                      ? `${formatTime(pkg.window_start)} – ${formatTime(pkg.window_end)} (${pkg.duration_minutes ?? ''} min)`
                      : `${pkg.duration_minutes} minutes, anytime`}
                  </p>
                  <p className="text-sm font-medium text-blue-600">{pkg.credit_cost} credits</p>
                </div>
                <button
                  onClick={() => { setConfirming(pkg.id); setConfirmData(pkg); }}
                  disabled={!fits || locked || redeeming}
                  className="btn btn-success"
                >
                  {fits ? 'Unlock' : 'Not enough'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {confirming && confirmData && (
        <div className="card border-blue-400 bg-blue-50">
          <h3 className="font-bold mb-2">Confirm Unlock</h3>
          <p className="text-sm mb-2">
            <strong>{confirmData.name}</strong> — {confirmData.credit_cost} credits<br />
            {confirmData.window_start
              ? `Unlocks at ${formatTime(confirmData.window_start)}, relocks at ${formatTime(confirmData.window_end)}`
              : `Unlocks now for ${confirmData.duration_minutes} minutes`}
          </p>
          <p className="text-sm text-gray-500 mb-3">
            Balance after: {balance - confirmData.credit_cost} credits
          </p>
          <div className="flex gap-2">
            <button onClick={() => handleRedeem(confirmData)} disabled={redeeming} className="btn btn-success flex-1">
              {redeeming ? 'Unlocking...' : 'Confirm'}
            </button>
            <button onClick={() => { setConfirming(null); setConfirmData(null); }} className="btn btn-secondary flex-1">
              Cancel
            </button>
          </div>
        </div>
      )}

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}
    </div>
  );
}
