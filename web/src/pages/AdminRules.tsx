import React, { useEffect, useState } from 'react';
import { getWorkTypes, saveWorkType, getPackagesAdmin, savePackage } from '../api';

interface WorkTypeRow {
  id: string;
  name: string;
  unit_label: string;
  credit_per_unit: number;
  daily_cap_units: string | null;
  verification_mode: string;
  automation_key: string | null;
  auto_approve: boolean;
  bonus_window_start: string | null;
  bonus_window_end: string | null;
  bonus_multiplier: string | number;
}

interface BonusDraft {
  start: string;
  end: string;
  multiplier: string;
  open: boolean;
}

export default function AdminRules() {
  const [workTypes, setWorkTypes] = useState<WorkTypeRow[]>([]);
  const [packages, setPackages] = useState<any[]>([]);
  const [message, setMessage] = useState('');
  const [drafts, setDrafts] = useState<Record<string, BonusDraft>>({});

  useEffect(() => {
    getWorkTypes().then(res => setWorkTypes(res.workTypes)).catch(console.error);
    getPackagesAdmin().then(res => setPackages(res.packages)).catch(console.error);
  }, []);

  const draftFor = (wt: WorkTypeRow): BonusDraft =>
    drafts[wt.id] ?? {
      start: wt.bonus_window_start ? wt.bonus_window_start.slice(0, 5) : '',
      end: wt.bonus_window_end ? wt.bonus_window_end.slice(0, 5) : '',
      multiplier: String(Number(wt.bonus_multiplier ?? 1)),
      open: Boolean(wt.bonus_window_start && wt.bonus_window_end),
    };

  const setDraft = (id: string, patch: Partial<BonusDraft>) => {
    setDrafts(prev => {
      const cur = prev[id] ?? { start: '', end: '', multiplier: '1', open: false };
      return { ...prev, [id]: { ...cur, ...patch } };
    });
  };

  const handleSaveWorkType = async (name: string, field: string, value: any) => {
    const wt = workTypes.find(w => w.name === name);
    if (!wt) return;
    try {
      await saveWorkType({
        name,
        unitLabel: wt.unit_label,
        creditPerUnit: Number(wt.credit_per_unit),
        dailyCapUnits: wt.daily_cap_units ? Number(wt.daily_cap_units) : null,
        verificationMode: wt.verification_mode,
        automationKey: wt.automation_key,
        autoApprove: field === 'auto_approve' ? !wt.auto_approve : wt.auto_approve,
        [field === 'credit_per_unit' ? 'creditPerUnit' : field === 'daily_cap_units' ? 'dailyCapUnits' : 'autoApprove']: value,
      });
      setMessage('Saved');
      getWorkTypes().then(r => setWorkTypes(r.workTypes));
    } catch (err: any) { setMessage(err.message); }
  };

  const handleSaveBonus = async (wt: WorkTypeRow) => {
    const d = draftFor(wt);
    try {
      await saveWorkType({
        name: wt.name,
        unitLabel: wt.unit_label,
        creditPerUnit: Number(wt.credit_per_unit),
        dailyCapUnits: wt.daily_cap_units ? Number(wt.daily_cap_units) : null,
        verificationMode: wt.verification_mode,
        automationKey: wt.automation_key,
        autoApprove: wt.auto_approve,
        bonusWindowStart: d.start || null,
        bonusWindowEnd: d.end || null,
        bonusMultiplier: d.multiplier ? Number(d.multiplier) : 1,
      });
      setMessage(`Saved bonus settings for ${wt.name}`);
      getWorkTypes().then(r => setWorkTypes(r.workTypes));
    } catch (err: any) { setMessage(err.message); }
  };

  const bonusLabel = (wt: WorkTypeRow): string => {
    if (!wt.bonus_window_start || !wt.bonus_window_end) return '';
    const m = Number(wt.bonus_multiplier ?? 1);
    const times = `${wt.bonus_window_start.slice(0, 5)}–${wt.bonus_window_end.slice(0, 5)}`;
    return m > 1 ? ` · bonus ${m}× ${times}` : ` · bonus window ${times}`;
  };

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Work & Credit Rules</h1>

      {/* Work Types */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Work Types</h2>
        <div className="space-y-2">
          {workTypes.map((wt) => {
            const d = draftFor(wt);
            return (
              <div key={wt.id} className="bg-gray-50 rounded-lg p-3">
                <div className="flex justify-between items-start">
                  <div className="flex-1">
                    <p className="font-medium text-sm">{wt.name}</p>
                    <p className="text-xs text-gray-500">
                      {wt.credit_per_unit} cr/{wt.unit_label}
                      {wt.daily_cap_units !== null && ` · cap ${wt.daily_cap_units}/day`}
                      {wt.automation_key && ` · auto: ${wt.automation_key}`}
                      {bonusLabel(wt)}
                    </p>
                  </div>
                  <div className="flex gap-1 items-center">
                    <label className="text-xs text-gray-500 mr-1">Auto-approve</label>
                    <input
                      type="checkbox"
                      checked={wt.auto_approve}
                      onChange={() => handleSaveWorkType(wt.name, 'auto_approve', !wt.auto_approve)}
                      className="rounded"
                    />
                  </div>
                </div>

                {/* Early-bird bonus */}
                <div className="mt-2">
                  <button
                    type="button"
                    className="text-xs text-blue-600 underline"
                    onClick={() => setDraft(wt.id, { open: !d.open })}
                  >
                    {d.open ? 'Hide bonus settings' : 'Early-bird bonus'}
                  </button>
                  {d.open && (
                    <div className="mt-2 space-y-2 rounded border border-gray-200 bg-white p-2">
                      <p className="text-xs text-gray-500">
                        Work submitted between these times earns multiplied credits
                        (household timezone). End earlier than start = window wraps
                        past midnight. Leave blank for no bonus.
                      </p>
                      <div className="flex gap-2 items-center flex-wrap">
                        <label className="text-xs text-gray-600">Start</label>
                        <input
                          type="time"
                          value={d.start}
                          onChange={(e) => setDraft(wt.id, { start: e.target.value })}
                          className="rounded border text-sm px-2 py-1"
                        />
                        <label className="text-xs text-gray-600">End</label>
                        <input
                          type="time"
                          value={d.end}
                          onChange={(e) => setDraft(wt.id, { end: e.target.value })}
                          className="rounded border text-sm px-2 py-1"
                        />
                        <label className="text-xs text-gray-600">Multiplier</label>
                        <input
                          type="number"
                          min={1}
                          step={0.5}
                          value={d.multiplier}
                          onChange={(e) => setDraft(wt.id, { multiplier: e.target.value })}
                          className="rounded border text-sm px-2 py-1 w-20"
                        />
                        <button
                          type="button"
                          className="text-xs rounded bg-blue-600 text-white px-3 py-1"
                          onClick={() => handleSaveBonus(wt)}
                        >
                          Save
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Access Packages */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Access Packages</h2>
        <div className="space-y-2">
          {packages.map((pkg) => (
            <div key={pkg.id} className="bg-gray-50 rounded-lg p-3 flex justify-between">
              <div>
                <p className="font-medium text-sm">{pkg.name}</p>
                <p className="text-xs text-gray-500">
                  {pkg.credit_cost} credits
                  {pkg.window_start ? ` · ${pkg.window_start.slice(0,5)}–${pkg.window_end.slice(0,5)}` : ` · ${pkg.duration_minutes} min flexible`}
                </p>
              </div>
              <span className={`text-xs px-2 py-1 rounded ${pkg.is_active ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'}`}>
                {pkg.is_active ? 'Active' : 'Inactive'}
              </span>
            </div>
          ))}
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}
    </div>
  );
}
