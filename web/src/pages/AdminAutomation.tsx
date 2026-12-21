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
                  </p>
                  <p className="text-xs text-gray-500">
                    {run.credits_awarded} credits awarded
                    {run.error && ` · Error: ${run.error.slice(0, 80)}`}
                  </p>
                  {run.summary_json?.providers && (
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
