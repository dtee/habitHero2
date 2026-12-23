import React, { useEffect, useMemo, useRef, useState } from 'react';
import { editSubmission, submitWork, ApiError } from '../api';

export interface LogWorkInitial {
  id?: string;
  workTypeId?: string;
  units?: number;
  note?: string;
  workDate?: string;
}

interface WorkTypeOption {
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
  categoryId?: string | null;
  categoryName?: string | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onDone: (message?: string) => void | Promise<void>;
  me: any;
  mode?: 'create' | 'edit';
  initial?: LogWorkInitial;
}

function newKey(): string {
  try {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return `manual-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function shiftDate(dateOnly: string, days: number): string {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function plural(label: string, n: number): string {
  if (n === 1) return label;
  return /s$/i.test(label) ? label : `${label}s`;
}

export default function LogWorkSheet({
  open,
  onClose,
  onDone,
  me,
  mode = 'create',
  initial,
}: Props) {
  const [workTypeId, setWorkTypeId] = useState('');
  const [units, setUnits] = useState('');
  const [note, setNote] = useState('');
  const [workDate, setWorkDate] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(newKey());
  const firstFieldRef = useRef<HTMLSelectElement | null>(null);
  const initialId = initial?.id ?? '';

  const workTypes: WorkTypeOption[] = useMemo(
    () =>
      (me?.earnToday ?? []).filter(
        (w: any) => w.verificationMode === 'MANUAL' || w.verificationMode === 'HYBRID'
      ),
    [me]
  );

  // Reset form each time the sheet opens (and between edit targets).
  useEffect(() => {
    if (!open) return;
    const eligibleIds = new Set(workTypes.map((w) => w.id));
    setWorkTypeId(initial?.workTypeId && eligibleIds.has(initial.workTypeId) ? initial.workTypeId : '');
    setUnits(initial?.units !== undefined ? String(initial.units) : '');
    setNote(initial?.note ?? '');
    setWorkDate(initial?.workDate ?? me?.today ?? '');
    setError('');
    setSubmitting(false);
    setIdempotencyKey(newKey());
    const t = setTimeout(() => firstFieldRef.current?.focus(), 30);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, initialId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const selected = workTypes.find((w) => w.id === workTypeId) ?? null;
  const quantityNum = Number(units);

  // Group by category (admin-managed); uncategorized types fall under "Other".
  const categories = new Map<string, WorkTypeOption[]>();
  for (const w of workTypes) {
    const key = w.categoryName ?? 'Other';
    if (!categories.has(key)) categories.set(key, []);
    categories.get(key)!.push(w);
  }
  const categoryOrder = [...categories.keys()].sort((a, b) => {
    if (a === 'Other') return 1;
    if (b === 'Other') return -1;
    return a.localeCompare(b);
  });

  const backdateDays = Number(me?.backdating?.enabledDays ?? 0);
  const today = String(me?.today ?? '');
  const minDate = backdateDays > 0 && today ? shiftDate(today, -backdateDays) : '';
  const showBackdate = backdateDays > 0 && today !== '';

  function describeCap(w: WorkTypeOption): string {
    if (w.capMode === 'uncapped') return 'No daily limit';
    if (w.capMode === 'soft_review') {
      return `Parent review after ${w.reviewAfter ?? w.cap} ${plural(w.unitLabel, Number(w.reviewAfter ?? w.cap ?? 0))} today`;
    }
    const left = w.remainingUnits ?? 0;
    if (left <= 0) return `Daily limit reached (${w.usedToday}/${w.cap} ${w.unitLabel}s used)`;
    return `${w.usedToday} of ${w.cap} used · ${left} left today`;
  }

  function clientError(): string | null {
    if (!selected) return 'Choose a work type';
    if (units.trim() === '') return 'Enter a quantity greater than 0';
    if (!Number.isFinite(quantityNum) || !Number.isInteger(quantityNum) || quantityNum <= 0) {
      return 'Quantity must be a whole number greater than 0';
    }
    if (mode === 'create' && selected.capMode === 'hard_cap') {
      const left = selected.remainingUnits ?? 0;
      if (left <= 0) return 'Daily limit reached';
      if (quantityNum > left) {
        return `Daily limit reached — only ${left} ${plural(selected.unitLabel, left)} left today`;
      }
    }
    return null;
  }

  const estimate = selected && Number.isInteger(quantityNum) && quantityNum > 0
    ? Math.round(quantityNum * selected.creditPerUnit)
    : null;
  const softWillReview =
    selected?.capMode === 'soft_review' &&
    Number.isInteger(quantityNum) &&
    quantityNum > 0 &&
    (selected.usedToday + quantityNum > (selected.reviewAfter ?? selected.cap ?? Infinity));

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const problem = clientError();
    if (problem) {
      setError(problem);
      return;
    }
    if (!selected) return;
    setSubmitting(true);
    setError('');
    try {
      let res: any;
      if (mode === 'edit' && initial?.id) {
        res = await editSubmission(initial.id, {
          workTypeId: selected.id,
          units: quantityNum,
          note: note || undefined,
          workDate: showBackdate ? workDate : undefined,
        });
      } else {
        res = await submitWork(selected.id, quantityNum, note || undefined, {
          workDate: showBackdate ? workDate : undefined,
          idempotencyKey,
        });
      }
      await onDone(
        res?.reviewFlag
          ? `Logged ${quantityNum} ${plural(selected.unitLabel, quantityNum)} — sent to a parent for review.`
          : `Logged ${quantityNum} ${plural(selected.unitLabel, quantityNum)}. Waiting for parent approval.`
      );
      onClose();
    } catch (err: any) {
      // A parent reviewed the item before this edit/cancel: refresh and show
      // the current status (spec §7.3).
      if (mode === 'edit' && err instanceof ApiError && err.status === 409) {
        await onDone(err.message);
        onClose();
        return;
      }
      const message =
        err instanceof ApiError && err.code === 'CAP_REACHED'
          ? err.message
          : err?.message ?? 'Could not save this work item';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="log-work-title"
        className="w-full sm:max-w-lg bg-white rounded-t-2xl sm:rounded-2xl shadow-xl max-h-[92vh] overflow-y-auto p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
      >
        <div className="flex items-start justify-between gap-2 mb-3">
          <div>
            <h2 id="log-work-title" className="text-lg font-bold">
              {mode === 'edit' ? 'Edit logged work' : 'Log work'}
            </h2>
            {mode === 'edit' && (
              <p className="text-xs text-gray-500">Stays pending until a parent reviews it.</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-gray-500 hover:text-gray-800 px-2 py-1 rounded"
            aria-label="Close Log work"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label htmlFor="log-work-type" className="block text-sm font-medium mb-1">
              Work type
            </label>
            <select
              id="log-work-type"
              ref={firstFieldRef}
              value={workTypeId}
              onChange={(e) => {
                setWorkTypeId(e.target.value);
                setError('');
              }}
              className="w-full border rounded-lg px-3 py-2 min-w-0"
              required
            >
              <option value="">Select work type…</option>
              {categoryOrder.map((cat) => {
                const items = categories.get(cat) ?? [];
                const sorted = [...items].sort((a, b) => a.unitLabel.localeCompare(b.unitLabel) || a.name.localeCompare(b.name));
                return (
                  <optgroup key={cat} label={cat === 'Other' ? 'Other' : cat}>
                    {sorted.map((w) => {
                      const full = mode === 'create' && w.capMode === 'hard_cap' && (w.remainingUnits ?? 0) <= 0;
                      return (
                        <option key={w.id} value={w.id} disabled={full}>
                          {w.name} ({w.creditPerUnit} cr/{w.unitLabel}) — {describeCap(w)}
                        </option>
                      );
                    })}
                  </optgroup>
                );
              })}
            </select>
            {selected && (
              <p
                className={`text-xs mt-1 ${
                  selected.capMode === 'hard_cap' && (selected.remainingUnits ?? 0) <= 0
                    ? 'text-red-600'
                    : selected.capMode === 'soft_review'
                      ? 'text-orange-600'
                      : 'text-gray-500'
                }`}
              >
                {selected.capMode === 'hard_cap'
                  ? `${selected.usedToday} of ${selected.cap} used · ${selected.remainingUnits ?? 0} left today`
                  : selected.capMode === 'soft_review'
                    ? `Parent review after ${selected.reviewAfter ?? selected.cap} ${plural(selected.unitLabel, Number(selected.reviewAfter ?? selected.cap ?? 0))} today. Requests above ${selected.reviewAfter ?? selected.cap} today are sent to a parent to review.`
                    : 'No daily limit'}
              </p>
            )}
          </div>

          <div>
            <label htmlFor="log-work-units" className="block text-sm font-medium mb-1">
              Quantity {selected ? `(${plural(selected.unitLabel, 2)})` : ''}
            </label>
            <div className="flex items-stretch gap-1">
              <button
                type="button"
                aria-label="Decrease quantity"
                onClick={() => setUnits(String(Math.max(1, (Number.isFinite(quantityNum) ? quantityNum : 1) - 1)))}
                className="btn btn-secondary px-4 min-w-[44px]"
              >
                −
              </button>
              <input
                id="log-work-units"
                type="number"
                inputMode="numeric"
                step="1"
                min="1"
                value={units}
                onChange={(e) => {
                  setUnits(e.target.value);
                  setError('');
                }}
                placeholder="Enter quantity"
                className="flex-1 min-w-0 border rounded-lg px-3 py-2 text-center"
                required
              />
              <button
                type="button"
                aria-label="Increase quantity"
                onClick={() => setUnits(String((Number.isFinite(quantityNum) && quantityNum >= 1 ? Math.floor(quantityNum) : 0) + 1))}
                className="btn btn-secondary px-4 min-w-[44px]"
              >
                +
              </button>
            </div>
            {selected && (
              <p className="text-xs text-gray-500 mt-1">Measured in {plural(selected.unitLabel, 2)}</p>
            )}
          </div>

          {estimate !== null && selected && (
            <div className="bg-blue-50 rounded-lg px-3 py-2">
              <p className="text-sm font-medium text-blue-800">Estimated +{estimate} credits</p>
              <p className="text-[11px] text-blue-600">
                Estimate only — final credits are set on approval. Any active bonus is applied by the server.
              </p>
              {softWillReview && (
                <p className="text-xs text-orange-700 mt-1">
                  This submission is above the review threshold and will be sent to a parent.
                </p>
              )}
            </div>
          )}

          {showBackdate && (
            <div>
              <label htmlFor="log-work-date" className="block text-sm font-medium mb-1">
                Work date
              </label>
              <input
                id="log-work-date"
                type="date"
                value={workDate}
                min={minDate}
                max={today}
                onChange={(e) => setWorkDate(e.target.value)}
                className="w-full border rounded-lg px-3 py-2"
              />
              <p className="text-xs text-gray-500 mt-1">
                Choose a date in the last {backdateDays} day{backdateDays === 1 ? '' : 's'}. Future dates are not allowed.
              </p>
            </div>
          )}

          <div>
            <label htmlFor="log-work-note" className="block text-sm font-medium mb-1">
              Note <span className="font-normal text-gray-500">(optional)</span>
            </label>
            <input
              id="log-work-note"
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Finished 2 lessons on fractions"
              className="w-full border rounded-lg px-3 py-2"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse sm:flex-row gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="btn btn-secondary w-full sm:w-auto"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="btn btn-primary w-full sm:flex-1"
            >
              {submitting ? (mode === 'edit' ? 'Saving…' : 'Submitting…') : mode === 'edit' ? 'Save changes' : 'Submit for approval'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
