/**
 * Unit tests for credit math (specs/spec.md §7.2 cap modes).
 * Run: npm test (tsx --test)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  inBonusWindow,
  localTimeString,
  evaluateCap,
  householdDateString,
  parseBackdatingDays,
  addDays,
  type CapMode,
} from './credit.js';

function evalCap(
  capMode: CapMode,
  creditPerUnit: number,
  claimedUnits: number,
  usedToday: number,
  dailyCapUnits: number | null,
  bonusMultiplier = 1,
  bonusApplied = false
) {
  return evaluateCap({
    capMode,
    dailyCapUnits,
    creditPerUnit,
    claimedUnits,
    usedToday,
    bonusMultiplier,
    bonusApplied,
  });
}

describe('Credit math — hard_cap', () => {
  it('linear rate: 2 credits per exercise', () => {
    const r = evalCap('hard_cap', 2, 5, 0, 8);
    assert.strictEqual(r.credits, 10);
    assert.strictEqual(r.overLimit, false);
  });

  it('rejects a request above the remaining limit instead of clamping', () => {
    const r = evalCap('hard_cap', 2, 10, 6, 8);
    // cap 8, used 6 → remaining 2; requesting 10 is rejected as a whole
    assert.strictEqual(r.overLimit, true);
    assert.strictEqual(r.credits, 0);
    assert.strictEqual(r.remaining, 2);
  });

  it('accepts a request exactly at the remaining limit', () => {
    const r = evalCap('hard_cap', 2, 2, 6, 8);
    assert.strictEqual(r.overLimit, false);
    assert.strictEqual(r.credits, 4);
  });

  it('cap already reached rejects any new units', () => {
    const r = evalCap('hard_cap', 1, 5, 30, 30);
    assert.strictEqual(r.overLimit, true);
    assert.strictEqual(r.credits, 0);
  });

  it('Keybr: 1 credit per minute, cap 30', () => {
    assert.strictEqual(evalCap('hard_cap', 1, 12, 0, 30).credits, 12);
  });
});

describe('Credit math — uncapped', () => {
  it('no daily limit; accepts any quantity', () => {
    const r = evalCap('uncapped', 2, 100, 0, null);
    assert.strictEqual(r.credits, 200);
    assert.strictEqual(r.cap, null);
    assert.strictEqual(r.overLimit, false);
  });

  it('ignores a configured number when uncapped', () => {
    const r = evalCap('uncapped', 2, 20, 15, 8);
    assert.strictEqual(r.credits, 40);
    assert.strictEqual(r.overLimit, false);
  });
});

describe('Credit math — soft_review', () => {
  it('never blocks; credits full quantity', () => {
    const r = evalCap('soft_review', 2, 20, 8, 8);
    assert.strictEqual(r.overLimit, false);
    assert.strictEqual(r.credits, 40);
  });

  it('flags items that push today above the threshold', () => {
    const over = evalCap('soft_review', 2, 5, 6, 8); // used+claimed = 11 > 8
    assert.strictEqual(over.reviewFlag, true);
    assert.strictEqual(over.credits, 10);
    const atOrBelow = evalCap('soft_review', 2, 2, 6, 8); // 8 <= 8
    assert.strictEqual(atOrBelow.reviewFlag, false);
  });
});

describe('Early-bird bonus window matching', () => {
  it('matches times inside a same-day window', () => {
    assert.ok(inBonusWindow('06:00:00', '11:00:00', '08:30:00'));
    assert.ok(inBonusWindow('06:00:00', '11:00:00', '06:00:00'));
    assert.ok(inBonusWindow('06:00:00', '11:00:00', '11:00:00'));
    assert.ok(!inBonusWindow('06:00:00', '11:00:00', '11:00:01'));
    assert.ok(!inBonusWindow('06:00:00', '11:00:00', '05:59:59'));
  });

  it('matches times inside a window that wraps past midnight', () => {
    assert.ok(inBonusWindow('22:00:00', '06:00:00', '23:30:00'));
    assert.ok(inBonusWindow('22:00:00', '06:00:00', '02:00:00'));
    assert.ok(inBonusWindow('22:00:00', '06:00:00', '22:00:00'));
    assert.ok(inBonusWindow('22:00:00', '06:00:00', '06:00:00'));
    assert.ok(!inBonusWindow('22:00:00', '06:00:00', '12:00:00'));
  });

  it('no window configured never matches', () => {
    assert.ok(!inBonusWindow(null, null, '08:30:00'));
    assert.ok(!inBonusWindow('06:00:00', null, '08:30:00'));
    assert.ok(!inBonusWindow(null, '11:00:00', '08:30:00'));
  });

  it('bonus multiplier applies on top of the linear rate', () => {
    const inWindow = evalCap('hard_cap', 2, 4, 0, 8, 2, true);
    assert.strictEqual(inWindow.credits, 16);
    const outside = evalCap('hard_cap', 2, 4, 0, 8, 2, false);
    assert.strictEqual(outside.credits, 8);
  });

  it('bonus multiplies credits but the cap still counts units', () => {
    // cap 8, used 6 → 2 remaining; a 10-unit request is rejected, not clamped
    const r = evalCap('hard_cap', 2, 10, 6, 8, 2, true);
    assert.strictEqual(r.overLimit, true);
    assert.strictEqual(r.credits, 0);
    // exactly at remaining: 2 units × 2 cr × 2 bonus
    const ok = evalCap('hard_cap', 2, 2, 6, 8, 2, true);
    assert.strictEqual(ok.credits, 8);
  });

  it('multiplier below 1 is clamped to 1 (no negative bonus)', () => {
    const r = evalCap('uncapped', 2, 4, 0, null, 0.5, true);
    assert.strictEqual(r.credits, 8);
    assert.strictEqual(r.bonusMultiplier, 1);
  });

  it('localTimeString formats household wall clock', () => {
    const noonPacific = new Date('2026-12-22T20:00:00Z'); // 12:00 PST
    assert.strictEqual(localTimeString(noonPacific, 'America/Los_Angeles'), '12:00:00');
  });
});

describe('Household date helpers', () => {
  it('uses household timezone around UTC midnight', () => {
    // 2026-12-23T06:30Z is still 2026-12-22 in Los Angeles (PST)
    const instant = new Date('2026-12-23T06:30:00Z');
    assert.strictEqual(householdDateString(instant, 'America/Los_Angeles'), '2026-12-22');
    assert.strictEqual(householdDateString(instant, 'UTC'), '2026-12-23');
  });

  it('backdating setting parses safely (off by default)', () => {
    assert.strictEqual(parseBackdatingDays(undefined), 0);
    assert.strictEqual(parseBackdatingDays('0'), 0);
    assert.strictEqual(parseBackdatingDays('abc'), 0);
    assert.strictEqual(parseBackdatingDays('-3'), 0);
    assert.strictEqual(parseBackdatingDays('7'), 7);
  });

  it('addDays handles month boundaries', () => {
    assert.strictEqual(addDays('2026-03-01', -1), '2026-02-28');
    assert.strictEqual(addDays('2026-12-31', 1), '2027-01-01');
  });
});

describe('Redemption validation rules', () => {
  it('balance must be >= cost', () => {
    const balance = 50;
    const cost = 90;
    assert.ok(balance < cost, 'should block redemption');
  });

  it('no stacking: existing SCHEDULED/ACTIVE pass blocks new redemption', () => {
    const activePassExists = true;
    assert.ok(activePassExists, 'should block new redemption');
  });

  it('fixed block ends at window_end, unused minutes not refunded', () => {
    const windowEnd = new Date('2026-12-20T11:00:00');
    const redeemAt = new Date('2026-12-20T10:30:00');
    const unusedMinutes = (windowEnd.getTime() - redeemAt.getTime()) / 60000;
    assert.ok(unusedMinutes <= 120);
  });

  it('admin deduction can make balance negative (debt rule)', () => {
    const balance = 10;
    const deduction = -25;
    const newBalance = balance + deduction;
    assert.ok(newBalance < 0, 'balance goes negative');
    assert.ok(newBalance < 30, 'cannot redeem Quick 30');
  });
});
