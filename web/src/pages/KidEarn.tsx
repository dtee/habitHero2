import React, { useEffect, useState } from 'react';
import { getMe, submitWork, runAutoCheck } from '../api';

interface AutoLine {
  text: string;
  tone: 'good' | 'bad' | 'muted';
  sub?: string[];
}

function formatAttributes(attrs: unknown): string {
  if (!attrs || typeof attrs !== 'object') return '';
  return Object.entries(attrs as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== 'unknown')
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(' · ');
}

export default function KidEarn() {
  const [data, setData] = useState<any>(null);
  const [selectedWork, setSelectedWork] = useState('');
  const [units, setUnits] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [autoChecking, setAutoChecking] = useState(false);
  const [autoLines, setAutoLines] = useState<AutoLine[]>([]);
  const [message, setMessage] = useState('');

  useEffect(() => {
    getMe().then(setData).catch(console.error);
  }, []);

  const handleAutoCheck = async () => {
    setAutoChecking(true);
    setAutoLines([]);
    try {
      const res = await runAutoCheck();
      const accounts = Array.isArray(res.accounts) ? res.accounts : [];
      if (!accounts.length) {
        setAutoLines([
          {
            text: res.error || 'No linked accounts yet — ask a parent to add one.',
            tone: 'muted',
          },
        ]);
      } else {
        setAutoLines(
          accounts.map((a: any): AutoLine => {
            const who = `${a.provider}${a.label ? ` (${a.label})` : ''}`;
            if (a.status === 'ok') {
              const attrs = formatAttributes(a.attributes);
              const work: Array<{ name: string; credits: number; attributes: unknown }> = Array.isArray(
                a.work
              )
                ? a.work
                : [];
              const sub = work.map((w) => {
                const wAttrs = formatAttributes(w.attributes);
                return `${w.name}: ${wAttrs ? `${wAttrs} → ` : ''}+${w.credits} cr`;
              });
              return {
                text:
                  a.credits > 0
                    ? `+${a.credits} credits (${who})${attrs ? ` · ${attrs}` : ''}`
                    : `No new work detected (${who})${attrs ? ` · ${attrs}` : ''}`,
                tone: a.credits > 0 ? 'good' : 'muted',
                sub,
              };
            }
            if (a.status === 'error') {
              return { text: `${who}: ${a.error ?? 'check failed'}`, tone: 'bad' };
            }
            return { text: `${who}: ${a.note ?? 'skipped'}`, tone: 'muted' };
          })
        );
      }
      setData(await getMe());
    } catch (err: any) {
      setAutoLines([{ text: `Couldn't check automatically — ${err.message}`, tone: 'bad' }]);
    } finally {
      setAutoChecking(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await submitWork(selectedWork, Number(units), note || undefined);
      setMessage(`Submitted! ${res.credits} credits pending approval${res.capped ? ' (capped)' : ''}`);
      setData(await getMe());
      setSelectedWork('');
      setUnits('');
      setNote('');
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setSubmitting(false);
    }
  };

  if (!data) return <div className="p-4">Loading...</div>;

  const workTypes = data.earnToday.map((item: any) => ({
    name: item.name,
    unitLabel: item.unitLabel,
    creditPerUnit: item.creditPerUnit,
    cap: item.cap,
    usedToday: item.usedToday,
    remainingCredits: item.remainingCredits,
  }));

  // Sort by credits per unit (best value first)
  const sorted = [...workTypes].sort((a, b) => b.creditPerUnit - a.creditPerUnit);

  return (
    <div className="max-w-2xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Earn Credits</h1>

      {/* Auto-Check */}
      <div className="card">
        <button
          onClick={handleAutoCheck}
          disabled={autoChecking}
          className="btn btn-primary w-full"
        >
          {autoChecking ? 'Checking your linked accounts…' : '⚡ Check My Work (Auto)'}
        </button>
        {autoLines.length > 0 && (
          <div className="mt-2 space-y-1">
            {autoLines.map((line, idx) => (
              <div key={idx}>
                <p
                  className={`text-sm font-medium ${
                    line.tone === 'good'
                      ? 'text-green-600'
                      : line.tone === 'bad'
                        ? 'text-red-600'
                        : 'text-gray-500'
                  }`}
                >
                  {line.text}
                </p>
                {line.sub && line.sub.length > 0 && (
                  <div className="pl-3 mt-0.5 space-y-0.5">
                    {line.sub.map((s, i) => (
                      <p key={i} className="text-xs text-gray-500">
                        {s}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Catalog */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Work Catalog</h2>
        <div className="space-y-2">
          {sorted.map((item, idx) => (
            <div key={item.name} className="bg-gray-50 rounded-lg p-3">
              <div className="flex justify-between">
                <div>
                  <p className="font-medium">
                    {item.name}
                    {idx === 0 && <span className="ml-2 text-xs bg-yellow-100 text-yellow-800 px-2 py-0.5 rounded">Top Earner</span>}
                  </p>
                  <p className="text-xs text-gray-500">
                    {item.creditPerUnit} credit{item.creditPerUnit !== 1 ? 's' : ''} per {item.unitLabel}
                    {item.cap !== null && ` · ${item.usedToday}/${item.cap} used today`}
                  </p>
                </div>
                {item.remainingCredits !== null && item.remainingCredits > 0 && (
                  <span className="text-sm text-green-600 font-medium">+{item.remainingCredits}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Manual Submission */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Submit Work Manually</h2>
        <form onSubmit={handleSubmit} className="space-y-3">
          <select
            value={selectedWork}
            onChange={(e) => setSelectedWork(e.target.value)}
            className="w-full border rounded-lg px-3 py-2"
            required
          >
            <option value="">Select work type...</option>
            {workTypes.map((item: any) => (
              <option key={item.name} value={item.name}>
                {item.name} ({item.creditPerUnit} cr/{item.unitLabel})
              </option>
            ))}
          </select>
          <input
            type="number"
            value={units}
            onChange={(e) => setUnits(e.target.value)}
            placeholder="Units completed (e.g. 15 minutes, 3 lessons)"
            className="w-full border rounded-lg px-3 py-2"
            required
            min="1"
          />
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional note (e.g. Finished 2 lessons on fractions)"
            className="w-full border rounded-lg px-3 py-2"
          />
          <button type="submit" disabled={submitting || !selectedWork} className="btn btn-primary w-full">
            {submitting ? 'Submitting...' : 'Submit for Approval'}
          </button>
        </form>
        {message && <p className="mt-2 text-sm font-medium">{message}</p>}
      </div>
    </div>
  );
}
