import React, { useEffect, useState } from 'react';
import { getAutomationRuns } from '../api';

export default function AdminAutomation() {
  const [runs, setRuns] = useState<any[]>([]);

  useEffect(() => {
    getAutomationRuns().then(res => setRuns(res.runs)).catch(console.error);
  }, []);

  const statusColor = (s: string) =>
    s === 'SUCCESS' ? 'bg-green-100 text-green-800' :
    s === 'PARTIAL' ? 'bg-yellow-100 text-yellow-800' :
    s === 'FAILED' ? 'bg-red-100 text-red-800' :
    'bg-gray-100 text-gray-600';

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Automation Logs</h1>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Recent Runs</h2>
        <div className="space-y-2">
          {runs.map((run) => (
            <div key={run.id} className="bg-gray-50 rounded-lg p-3">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-sm font-medium">
                    {run.trigger === 'KID_BUTTON' ? 'Kid triggered' : 'Scheduled'} · {new Date(run.started_at).toLocaleString()}
                    {run.user_name ? ` · ${run.user_name}` : run.user_email ? ` · ${run.user_email}` : ''}
                  </p>
                  <p className="text-xs text-gray-500">
                    {run.credits_awarded} credits awarded
                    {run.error && ` · Error: ${String(run.error).slice(0, 140)}`}
                  </p>
                  {Array.isArray(run.summary_json?.accounts) && (
                    <div className="text-xs text-gray-500 mt-1 space-y-0.5">
                      {run.summary_json.accounts.map((a: any, idx: number) => {
                        const who = `${a.provider}${a.label ? ` (${a.label})` : ''}`;
                        return (
                          <p key={a.accountId ?? `${a.provider}-${idx}`}>
                            {who}: {a.status}
                            {a.status === 'ok' && a.credits ? ` (+${a.credits} credits, ${a.units} units)` : ''}
                            {a.status === 'error' && a.error ? ` — ${a.error}` : ''}
                            {a.status === 'skipped' && a.note ? ` — ${a.note}` : ''}
                          </p>
                        );
                      })}
                    </div>
                  )}
                  {!Array.isArray(run.summary_json?.accounts) && Array.isArray(run.summary_json?.providers) && (
                    <p className="text-xs text-gray-500 mt-1">
                      {run.summary_json.providers.map((p: any) => `${p.key}: ${p.status}${p.credits ? ` (+${p.credits})` : ''}`).join(', ')}
                    </p>
                  )}
                </div>
                <span className={`text-xs px-2 py-1 rounded ${statusColor(run.status)}`}>{run.status}</span>
              </div>
            </div>
          ))}
          {runs.length === 0 && <p className="text-sm text-gray-500">No automation runs yet.</p>}
        </div>
      </div>
    </div>
  );
}
