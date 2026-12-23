import React, { useEffect, useState } from 'react';
import { getWorkTypes, saveWorkType, getPackagesAdmin, savePackage, getWorkCategories, addWorkCategory, updateWorkCategory, deleteWorkCategory } from '../api';

interface WorkTypeRow {
  id: string;
  name: string;
  unit_label: string;
  credit_per_unit: number;
  daily_cap_units: string | null;
  cap_mode: 'hard_cap' | 'uncapped' | 'soft_review';
  verification_mode: string;
  automation_key: string | null;
  auto_approve: boolean;
  bonus_window_start: string | null;
  bonus_window_end: string | null;
  bonus_multiplier: string | number;
  category_id: string | null;
  category_name: string | null;
}

interface CategoryRow {
  id: string;
  name: string;
  sortOrder: number;
  workTypeCount: number;
}

interface BonusDraft {
  start: string;
  end: string;
  multiplier: string;
  open: boolean;
}

interface CapDraft {
  mode: 'hard_cap' | 'uncapped' | 'soft_review';
  threshold: string;
}

export default function AdminRules() {
  const [workTypes, setWorkTypes] = useState<WorkTypeRow[]>([]);
  const [packages, setPackages] = useState<any[]>([]);
  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [message, setMessage] = useState('');
  const [newCategoryName, setNewCategoryName] = useState('');
  const [renamingCategory, setRenamingCategory] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [drafts, setDrafts] = useState<Record<string, BonusDraft>>({});
  const [capDrafts, setCapDrafts] = useState<Record<string, CapDraft>>({});

  const refreshCategories = () => getWorkCategories().then(r => setCategories(r.categories)).catch(console.error);

  useEffect(() => {
    getWorkTypes().then(res => setWorkTypes(res.workTypes)).catch(console.error);
    getPackagesAdmin().then(res => setPackages(res.packages)).catch(console.error);
    refreshCategories();
  }, []);

  const handleAddCategory = async () => {
    const name = newCategoryName.trim();
    if (!name) { setMessage('Enter a category name'); return; }
    try {
      await addWorkCategory(name);
      setMessage('Category added');
      setNewCategoryName('');
      refreshCategories();
    } catch (err: any) { setMessage(err.message); }
  };

  const handleRenameCategory = async (id: string) => {
    const name = renameValue.trim();
    if (!name) { setMessage('Enter a new name'); return; }
    try {
      await updateWorkCategory(id, { name });
      setMessage('Category renamed');
      setRenamingCategory(null);
      setRenameValue('');
      refreshCategories();
    } catch (err: any) { setMessage(err.message); }
  };

  const handleDeleteCategory = async (cat: CategoryRow) => {
    if (!window.confirm(`Delete category "${cat.name}"? ${cat.workTypeCount} work type${cat.workTypeCount === 1 ? '' : 's'} will become Uncategorized.`)) return;
    try {
      const res = await deleteWorkCategory(cat.id);
      setMessage(`Category deleted (${res.unassignedWorkTypes} work type${res.unassignedWorkTypes === 1 ? '' : 's'} now uncategorized)`);
      refreshCategories();
      getWorkTypes().then(r => setWorkTypes(r.workTypes)).catch(console.error);
    } catch (err: any) { setMessage(err.message); }
  };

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

  const capDraftFor = (wt: WorkTypeRow): CapDraft =>
    capDrafts[wt.id] ?? {
      mode: wt.cap_mode ?? (wt.daily_cap_units !== null ? 'hard_cap' : 'uncapped'),
      threshold: wt.daily_cap_units !== null ? String(Number(wt.daily_cap_units)) : '',
    };

  const setCapDraft = (id: string, patch: Partial<CapDraft>) => {
    setCapDrafts(prev => {
      const wt = workTypes.find(w => w.id === id);
      const cur =
        prev[id] ??
        (wt
          ? {
              mode: (wt.cap_mode ?? 'hard_cap') as CapDraft['mode'],
              threshold: wt.daily_cap_units !== null ? String(Number(wt.daily_cap_units)) : '',
            }
          : { mode: 'hard_cap' as const, threshold: '' });
      return { ...prev, [id]: { ...cur, ...patch } };
    });
  };

  const saveWt = async (wt: WorkTypeRow, overrides: Record<string, unknown> = {}) => {
    try {
      await saveWorkType({
        name: wt.name,
        unitLabel: wt.unit_label,
        creditPerUnit: Number(wt.credit_per_unit),
        dailyCapUnits: wt.daily_cap_units ? Number(wt.daily_cap_units) : null,
        capMode: wt.cap_mode ?? (wt.daily_cap_units ? 'hard_cap' : 'uncapped'),
        verificationMode: wt.verification_mode,
        automationKey: wt.automation_key,
        autoApprove: wt.auto_approve,
        bonusWindowStart: wt.bonus_window_start,
        bonusWindowEnd: wt.bonus_window_end,
        bonusMultiplier: Number(wt.bonus_multiplier ?? 1),
        categoryId: wt.category_id,
        ...overrides,
      });
      setMessage('Saved');
      getWorkTypes().then(r => setWorkTypes(r.workTypes));
    } catch (err: any) { setMessage(err.message); }
  };

  const handleSaveCap = async (wt: WorkTypeRow) => {
    const d = capDraftFor(wt);
    if (d.mode !== 'uncapped') {
      const n = Number(d.threshold);
      if (!Number.isFinite(n) || n <= 0) {
        setMessage('Enter a positive daily limit / review threshold, or choose Uncapped');
        return;
      }
    }
    await saveWt(wt, {
      capMode: d.mode,
      dailyCapUnits: d.mode === 'uncapped' ? null : Number(d.threshold),
    });
  };

  const handleSaveBonus = async (wt: WorkTypeRow) => {
    const d = draftFor(wt);
    await saveWt(wt, {
      bonusWindowStart: d.start || null,
      bonusWindowEnd: d.end || null,
      bonusMultiplier: d.multiplier ? Number(d.multiplier) : 1,
    });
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

      {/* Categories */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Categories</h2>
        <p className="text-xs text-gray-500 mb-2">
          Groups work types. The Log work sheet groups manual work by category; uncategorized work types fall under "Other".
        </p>
        <div className="space-y-2 mb-3">
          {categories.map((cat) => (
            <div key={cat.id} className="bg-gray-50 rounded-lg p-2 flex justify-between items-center">
              <div className="flex-1">
                {renamingCategory === cat.id ? (
                  <div className="flex gap-2 items-center">
                    <input
                      type="text"
                      value={renameValue}
                      onChange={e => setRenameValue(e.target.value)}
                      className="border rounded px-2 py-1 text-sm flex-1"
                      placeholder="New name"
                    />
                    <button onClick={() => handleRenameCategory(cat.id)} className="btn btn-primary text-xs px-2 py-1">Save</button>
                    <button onClick={() => { setRenamingCategory(null); setRenameValue(''); }} className="btn text-xs px-2 py-1">Cancel</button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-medium">{cat.name}</p>
                    <span className="text-xs text-gray-500">{cat.workTypeCount} work type{cat.workTypeCount === 1 ? '' : 's'}</span>
                  </div>
                )}
              </div>
              {renamingCategory !== cat.id && (
                <div className="flex gap-1">
                  <button onClick={() => { setRenamingCategory(cat.id); setRenameValue(cat.name); }} className="btn text-xs px-2 py-1">Rename</button>
                  <button onClick={() => handleDeleteCategory(cat)} className="btn btn-danger text-xs px-2 py-1">Delete</button>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={newCategoryName}
            onChange={e => setNewCategoryName(e.target.value)}
            placeholder="New category name"
            className="flex-1 border rounded-lg px-3 py-2 text-sm"
          />
          <button onClick={handleAddCategory} disabled={!newCategoryName.trim()} className="btn btn-primary text-sm px-3 py-2">Add category</button>
        </div>
      </div>

      {/* Work Types */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Work Types</h2>
        <div className="space-y-2">
          {workTypes.map((wt) => {
            const d = draftFor(wt);
            const cd = capDraftFor(wt);
            return (
              <div key={wt.id} className="bg-gray-50 rounded-lg p-3">
                <div className="flex justify-between items-start">
                  <div className="flex-1">
                    <p className="font-medium text-sm">{wt.name}</p>
                    <p className="text-xs text-gray-500">
                      {wt.credit_per_unit} cr/{wt.unit_label}
                      {wt.cap_mode === 'hard_cap' && ` · hard cap ${wt.daily_cap_units}/day`}
                      {wt.cap_mode === 'soft_review' && ` · review after ${wt.daily_cap_units}/day`}
                      {wt.cap_mode === 'uncapped' && ' · No daily limit'}
                      {wt.automation_key && ` · auto: ${wt.automation_key}`}
                      {bonusLabel(wt)}
                    </p>
                  </div>
                  <div className="flex gap-1 items-center">
                    <label className="text-xs text-gray-500 mr-1">Auto-approve</label>
                    <input
                      type="checkbox"
                      checked={wt.auto_approve}
                      onChange={() => saveWt(wt, { autoApprove: !wt.auto_approve })}
                      className="rounded"
                    />
                  </div>
                </div>

                {/* Category assignment */}
                <div className="mt-2 flex items-center gap-2">
                  <label htmlFor={`category-${wt.id}`} className="text-[11px] text-gray-500">Category</label>
                  <select
                    id={`category-${wt.id}`}
                    value={wt.category_id ?? ''}
                    onChange={(e) => saveWt(wt, { categoryId: e.target.value || null })}
                    className="rounded border text-xs px-2 py-1"
                  >
                    <option value="">Uncategorized (shows as "Other")</option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>{cat.name}</option>
                    ))}
                  </select>
                  {wt.category_name && <span className="text-xs text-gray-400">currently: {wt.category_name}</span>}
                </div>

                {/* Cap mode (spec §7.2) */}
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <div>
                    <label htmlFor={`cap-mode-${wt.id}`} className="block text-[11px] text-gray-500">
                      Cap mode
                    </label>
                    <select
                      id={`cap-mode-${wt.id}`}
                      value={cd.mode}
                      onChange={(e) => setCapDraft(wt.id, { mode: e.target.value as CapDraft['mode'] })}
                      className="rounded border text-xs px-2 py-1"
                    >
                      <option value="hard_cap">Hard cap (reject over limit)</option>
                      <option value="uncapped">Uncapped (no daily limit)</option>
                      <option value="soft_review">Soft review (flag + hold over threshold)</option>
                    </select>
                  </div>
                  {cd.mode !== 'uncapped' && (
                    <div>
                      <label htmlFor={`cap-threshold-${wt.id}`} className="block text-[11px] text-gray-500">
                        {cd.mode === 'soft_review' ? 'Review threshold' : 'Daily limit'} ({wt.unit_label}s)
                      </label>
                      <input
                        id={`cap-threshold-${wt.id}`}
                        type="number"
                        min={0.01}
                        step="1"
                        value={cd.threshold}
                        onChange={(e) => setCapDraft(wt.id, { threshold: e.target.value })}
                        className="rounded border text-xs px-2 py-1 w-24"
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    className="text-xs rounded bg-blue-600 text-white px-3 py-1"
                    onClick={() => handleSaveCap(wt)}
                  >
                    Save cap
                  </button>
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
