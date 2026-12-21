import React, { useEffect, useState } from 'react';
import { getCalendar } from '../api';

export default function AdminCalendar() {
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<any>(null);
  const [days, setDays] = useState<string[]>([]);

  useEffect(() => {
    // Build 14-day strip
    const strip: string[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      strip.push(d.toISOString().slice(0, 10));
    }
    setDays(strip);
  }, []);

  useEffect(() => {
    getCalendar(date).then(setData).catch(console.error);
  }, [date]);

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Day-by-Day Calendar</h1>

      {/* Date strip */}
      <div className="flex gap-1 flex-wrap">
        {days.map((d) => (
          <button
            key={d}
            onClick={() => setDate(d)}
            className={`px-2 py-1 rounded text-xs ${
              d === date ? 'bg-blue-600 text-white' : 'bg-gray-100 hover:bg-gray-200'
            }`}
          >
            {d.slice(5)}
          </button>
        ))}
      </div>

      {/* Day detail */}
      {data && (
        <div className="card">
          <h2 className="text-lg font-bold mb-2">{data.date}</h2>

          {/* Credits by work type */}
          {data.credits.length > 0 && (
            <div className="mb-3">
              <h3 className="text-sm font-medium text-gray-600 mb-1">Credits Earned</h3>
              {data.credits.map((c: any) => (
                <div key={c.work_type} className="flex justify-between text-sm bg-gray-50 rounded p-1">
                  <span>{c.work_type}</span>
                  <span className="font-medium text-green-600">+{c.credits}</span>
                </div>
              ))}
            </div>
          )}

          {/* Submissions */}
          {data.submissions.length > 0 && (
            <div className="mb-3">
              <h3 className="text-sm font-medium text-gray-600 mb-1">Submissions</h3>
              {data.submissions.map((s: any, i: number) => (
                <div key={i} className="flex justify-between text-sm bg-gray-50 rounded p-1">
                  <span>{s.status}: {s.count} ({s.credits} credits)</span>
                </div>
              ))}
            </div>
          )}

          {/* Redemptions */}
          {data.redemptions.length > 0 && (
            <div className="mb-3">
              <h3 className="text-sm font-medium text-gray-600 mb-1">Internet Sessions</h3>
              {data.redemptions.map((r: any, i: number) => (
                <div key={i} className="flex justify-between text-sm bg-gray-50 rounded p-1">
                  <span>{r.package} ({r.status})</span>
                  <span className="text-blue-600">-{r.credits_spent} cr</span>
                </div>
              ))}
            </div>
          )}

          {/* Bypasses */}
          {data.bypasses.length > 0 && (
            <div className="mb-3">
              <h3 className="text-sm font-medium text-yellow-600 mb-1">Emergency Unblocks</h3>
              {data.bypasses.map((b: any, i: number) => (
                <div key={i} className="flex justify-between text-sm bg-yellow-50 rounded p-1">
                  <span>{b.reason} by {b.requested_by}</span>
                  <span className="text-xs">
                    {new Date(b.starts_at).toLocaleTimeString()} –{' '}
                    {b.ends_at ? new Date(b.ends_at).toLocaleTimeString() : 'forever'}
                  </span>
                </div>
              ))}
            </div>
          )}

          {data.credits.length === 0 && data.submissions.length === 0 && data.redemptions.length === 0 && data.bypasses.length === 0 && (
            <p className="text-sm text-gray-500">No activity on this day.</p>
          )}
        </div>
      )}
    </div>
  );
}
