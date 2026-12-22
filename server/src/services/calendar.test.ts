/**
 * Unit tests for Calendar range and streak helpers (specs/spec.md §8).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mondayStart, monthBounds, eachDay, computeStreaks, normalizeView } from './calendar.js';

describe('Calendar view ranges', () => {
  it('Week starts on Monday (household calendar)', () => {
    // 2026-12-22 is a Tuesday
    assert.strictEqual(mondayStart('2026-12-22'), '2026-12-21');
    // Sunday belongs to the week that started the previous Monday
    assert.strictEqual(mondayStart('2026-12-27'), '2026-12-21');
    // Monday starts its own week
    assert.strictEqual(mondayStart('2026-12-21'), '2026-12-21');
    // Across a month boundary
    assert.strictEqual(mondayStart('2026-03-01'), '2026-02-23');
  });

  it('Month bounds cover the full calendar month, including leap February', () => {
    assert.deepStrictEqual(monthBounds('2026-12-22'), { from: '2026-12-01', to: '2026-12-31' });
    assert.deepStrictEqual(monthBounds('2028-02-10'), { from: '2028-02-01', to: '2028-02-29' });
    assert.deepStrictEqual(monthBounds('2026-02-10'), { from: '2026-02-01', to: '2026-02-28' });
  });

  it('eachDay enumerates inclusive household days', () => {
    assert.deepStrictEqual(eachDay('2026-12-30', '2027-01-02'), [
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
  });

  it('normalizes unknown views to Day', () => {
    assert.strictEqual(normalizeView(undefined), 'day');
    assert.strictEqual(normalizeView('month'), 'month');
    assert.strictEqual(normalizeView('3-4-days'), '3-4-days');
    assert.strictEqual(normalizeView('bogus'), 'day');
  });
});

describe('Calendar streak definition', () => {
  it('counts consecutive days ending on the selected day with awarded credits', () => {
    const days = new Map<string, Set<string>>([
      ['u1', new Set(['2026-12-22', '2026-12-21', '2026-12-20'])],
    ]);
    assert.strictEqual(computeStreaks(days, '2026-12-22').get('u1'), 3);
  });

  it('ends the run on a missing day and is 0 if the selected day has no award', () => {
    const days = new Map<string, Set<string>>([
      ['u1', new Set(['2026-12-22', '2026-12-20', '2026-12-19'])],
    ]);
    assert.strictEqual(computeStreaks(days, '2026-12-22').get('u1'), 1);
    const noSelected = new Map<string, Set<string>>([
      ['u1', new Set(['2026-12-21', '2026-12-20'])],
    ]);
    assert.strictEqual(computeStreaks(noSelected, '2026-12-22').get('u1'), 0);
  });

  it('computes each user independently (no aggregate streak)', () => {
    const days = new Map<string, Set<string>>([
      ['u1', new Set(['2026-12-22', '2026-12-21'])],
      ['u2', new Set(['2026-12-22'])],
    ]);
    const streaks = computeStreaks(days, '2026-12-22');
    assert.strictEqual(streaks.get('u1'), 2);
    assert.strictEqual(streaks.get('u2'), 1);
  });
});
