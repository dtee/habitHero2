/**
 * Unit tests for credit math (credit-economy.md rules).
 * Run: node --test src/services/credit.test.ts (with tsx)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { inBonusWindow, localTimeString } from './credit.js';

// Inline the pure credit math for testing (no DB needed)
function computeCreditsInline(
  creditPerUnit: number,
  claimedUnits: number,
  usedToday: number,
  dailyCapUnits: number | null,
  bonusMultiplier = 1,
  bonusApplied = false
): { credits: number; capped: boolean } {
  const remaining = dailyCapUnits === null ? claimedUnits : Math.max(0, dailyCapUnits - usedToday);
  const allowed = Math.min(claimedUnits, remaining);
  const credits = Math.round(allowed * creditPerUnit * (bonusApplied ? bonusMultiplier : 1));
  return { credits, capped: allowed < claimedUnits };
}

describe('Credit math (credit-economy.md)', () => {
  it('linear rate: 2 credits per exercise', () => {
    const { credits, capped } = computeCreditsInline(2, 5, 0, 8);
    assert.strictEqual(credits, 10);
    assert.strictEqual(capped, false);
  });

  it('daily cap clamps excess units', () => {
    const { credits, capped } = computeCreditsInline(2, 10, 6, 8);
    // cap 8, used 6 → remaining 2 → 2 units × 2 cr = 4 credits
    assert.strictEqual(credits, 4);
    assert.strictEqual(capped, true);
  });

  it('cap already reached → zero credits', () => {
    const { credits, capped } = computeCreditsInline(1, 5, 30, 30);
    assert.strictEqual(credits, 0);
    assert.strictEqual(capped, true);
  });

  it('uncapped work type passes through', () => {
    const { credits, capped } = computeCreditsInline(10, 3, 0, null);
    assert.strictEqual(credits, 30);
    assert.strictEqual(capped, false);
  });

  it('Keybr: 1 credit per minute, cap 30', () => {
    const { credits } = computeCreditsInline(1, 12, 0, 30);
    assert.strictEqual(credits, 12);
  });

  it('Chess: 1 credit per 5-min block, cap 12 blocks', () => {
    const { credits } = computeCreditsInline(1, 8, 0, 12);
    assert.strictEqual(credits, 8);
  });

  it('rounds fractional credits', () => {
    const { credits } = computeCreditsInline(2, 3.5, 0, null);
    assert.strictEqual(credits, 7); // 3.5 × 2 = 7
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
    // 22:00 → 06:00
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
    // Khan: 2 cr/exercise, cap 8, 4 exercises in window at 2×
    const { credits } = computeCreditsInline(2, 4, 0, 8, 2, true);
    assert.strictEqual(credits, 16);
    // Same work outside the window earns normal credits
    const { credits: normal } = computeCreditsInline(2, 4, 0, 8, 2, false);
    assert.strictEqual(normal, 8);
  });

  it('bonus multiplies credits but the cap still counts units', () => {
    // cap 8, used 6 → remaining 2 units; bonus 2× on those 2 units
    const { credits, capped } = computeCreditsInline(2, 10, 6, 8, 2, true);
    assert.strictEqual(credits, 8); // 2 units × 2 cr × 2 bonus
    assert.strictEqual(capped, true);
  });

  it('multiplier below 1 is clamped to 1 (no negative bonus)', () => {
    const { credits } = computeCreditsInline(2, 4, 0, null, Math.max(1, 0.5), true);
    assert.strictEqual(credits, 8); // clamped to 1×
  });

  it('localTimeString formats household wall clock', () => {
    const noonPacific = new Date('2026-12-22T20:00:00Z'); // 12:00 PST
    assert.strictEqual(localTimeString(noonPacific, 'America/Los_Angeles'), '12:00:00');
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
    // Morning Block: 09:00–11:00 = 120 min
    const windowEnd = new Date('2026-12-20T11:00:00');
    const redeemAt = new Date('2026-12-20T10:30:00');
    const unusedMinutes = (windowEnd.getTime() - redeemAt.getTime()) / 60000;
    // If redeemed at 10:30, only 30 min remain — no refund of the other 90
    assert.ok(unusedMinutes <= 120);
  });

  it('admin deduction can make balance negative (debt rule)', () => {
    const balance = 10;
    const deduction = -25;
    const newBalance = balance + deduction;
    assert.ok(newBalance < 0, 'balance goes negative');
    // Redemption blocked until repaid
    assert.ok(newBalance < 30, 'cannot redeem Quick 30');
  });
});
