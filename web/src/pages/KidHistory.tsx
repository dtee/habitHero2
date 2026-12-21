import React, { useEffect, useState } from 'react';
import { getHistory } from '../api';

export default function KidHistory() {
  const [data, setData] = useState<any>(null);

  useEffect(() => {
    getHistory().then(setData).catch(console.error);
  }, []);

  if (!data) return <div className="p-4">Loading...</div>;

  return (
    <div className="max-w-2xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">My History</h1>

      {/* Submissions */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Work Submissions</h2>
        <div className="space-y-2">
          {data.submissions.map((sub: any) => (
            <div key={sub.id} className="flex justify-between items-center bg-gray-50 rounded-lg p-2">
              <div>
                <p className="text-sm font-medium">{sub.work_type_name}</p>
                <p className="text-xs text-gray-500">
                  {sub.units_claimed} units · {new Date(sub.submitted_at).toLocaleDateString()}
                </p>
              </div>
              <span className={`text-xs px-2 py-1 rounded ${
                sub.status === 'APPROVED' ? 'bg-green-100 text-green-800' :
                sub.status === 'REJECTED' ? 'bg-red-100 text-red-800' :
                'bg-yellow-100 text-yellow-800'
              }`}>
                {sub.status}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Redemptions */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Internet Sessions</h2>
        <div className="space-y-2">
          {data.redemptions.map((red: any) => (
            <div key={red.id} className="flex justify-between items-center bg-gray-50 rounded-lg p-2">
              <div>
                <p className="text-sm font-medium">{red.package_name}</p>
                <p className="text-xs text-gray-500">
                  {new Date(red.starts_at).toLocaleString()} → {new Date(red.ends_at).toLocaleString()}
                </p>
              </div>
              <span className="text-xs text-blue-600 font-medium">-{red.credits_spent} cr</span>
            </div>
          ))}
        </div>
      </div>

      {/* Ledger */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Credit Ledger</h2>
        <div className="space-y-1">
          {data.ledger.map((entry: any, idx: number) => (
            <div key={idx} className="flex justify-between text-sm bg-gray-50 rounded p-1">
              <span className="text-gray-600">{entry.reason}</span>
              <span className={`font-medium ${entry.delta > 0 ? 'text-green-600' : 'text-red-600'}`}>
                {entry.delta > 0 ? '+' : ''}{entry.delta}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
