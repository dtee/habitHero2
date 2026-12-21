/**
 * Pure unit tests for provider adapters (no browser, network, or database).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { computeKeybrDelta } from './keybr.js';
import { matchesCourse, selectNewKhanSessions, type ExerciseSession } from './khan.js';
import { computeLichessBlocks, sumLichessSeconds, type LichessGame } from './lichess.js';
import type { WatermarkState } from './types.js';

const NOW = new Date('2026-12-21T18:00:00Z');
const TODAY = '2026-12-21';
const TZ = 'America/Los_Angeles';

function wm(partial: Partial<WatermarkState>): WatermarkState {
  return {
    lastSyncedAt: NOW,
    lastCounter: 0,
    syncedDay: TODAY,
    ...partial,
  };
}

describe('Keybr delta per account', () => {
  it('starts from zero when there is no watermark', () => {
    const result = computeKeybrDelta(900, null, TODAY, NOW);
    assert.strictEqual(result.deltaMinutes, 15);
    assert.deepStrictEqual(result.nextWatermark, {
      lastSyncedAt: NOW,
      lastCounter: 900,
      syncedDay: TODAY,
    });
  });

  it('awards only the delta since the account watermark', () => {
    const result = computeKeybrDelta(1200, wm({ lastCounter: 900 }), TODAY, NOW);
    assert.strictEqual(result.deltaMinutes, 5);
    assert.strictEqual(result.nextWatermark?.lastCounter, 1200);
  });

  it('resets the baseline on a new day', () => {
    const result = computeKeybrDelta(600, wm({ lastCounter: 1800, syncedDay: '2026-12-20' }), TODAY, NOW);
    assert.strictEqual(result.deltaMinutes, 10);
    assert.strictEqual(result.baselineSeconds, 0);
  });

  it('returns no item when no whole minute was added', () => {
    const result = computeKeybrDelta(920, wm({ lastCounter: 900 }), TODAY, NOW);
    assert.strictEqual(result.deltaMinutes, 0);
    assert.strictEqual(result.nextWatermark, null);
  });
});

describe('Khan Academy session filtering', () => {
  const session = (id: string, timestamp: string, title = 'Fractions'): ExerciseSession => ({
    id,
    title,
    timestamp,
    kind: 'Exercise',
  });

  it('maps course keywords', () => {
    assert.strictEqual(matchesCourse(session('1', ''), 'khan_fractions'), true);
    assert.strictEqual(matchesCourse({ title: 'Multiplying decimals' }, 'khan_mult_div'), true);
    assert.strictEqual(matchesCourse({ title: 'Word problems' }, 'khan_word_problems'), true);
    assert.strictEqual(matchesCourse({ title: 'Word problems' }, 'khan_fractions'), false);
  });

  it('keeps only today sessions after the account watermark', () => {
    const sessions = [
      session('old', '2026-12-21T15:00:00Z'), // before watermark
      session('new', '2026-12-21T17:00:00Z'), // after watermark, today local
      session('yesterday', '2026-12-20T18:00:00Z'), // local Dec 20
    ];
    const selected = selectNewKhanSessions(
      sessions,
      wm({ lastSyncedAt: new Date('2026-12-21T16:00:00Z') }),
      TODAY,
      TZ
    );
    assert.deepStrictEqual(selected.map((s) => s.id), ['new']);
  });

  it('counts all of today when no watermark exists', () => {
    const sessions = [session('a', '2026-12-21T15:00:00Z'), session('b', '2026-12-21T17:00:00Z')];
    assert.strictEqual(selectNewKhanSessions(sessions, null, TODAY, TZ).length, 2);
  });
});

describe('Lichess game time and blocks', () => {
  const base = new Date('2026-12-21T18:00:00Z').getTime();
  const game = (overrides: Partial<LichessGame>): LichessGame => ({
    createdAt: base,
    lastMoveAt: base + 10 * 60 * 1000,
    status: 'mate',
    speed: 'rapid',
    ...overrides,
  });

  it('counts only finished games created today, excluding correspondence and aborted', () => {
    const games: LichessGame[] = [
      game({}),
      game({ status: 'aborted', lastMoveAt: base + 60_000 }),
      game({ speed: 'correspondence' }),
      game({ createdAt: base - 24 * 60 * 60 * 1000, lastMoveAt: base - 23 * 60 * 60 * 1000 }),
    ];
    const result = sumLichessSeconds(games, TODAY, TZ);
    assert.deepStrictEqual(result, { seconds: 600, gameCount: 1 });
  });

  it('clamps very long games to 30 minutes', () => {
    const games = [game({ lastMoveAt: base + 3 * 60 * 60 * 1000 })];
    assert.strictEqual(sumLichessSeconds(games, TODAY, TZ).seconds, 1800);
  });

  it('awards whole 5-minute blocks and preserves leftover seconds', () => {
    const first = computeLichessBlocks(760, null, TODAY, NOW);
    assert.strictEqual(first.blocks, 2);
    assert.strictEqual(first.nextWatermark?.lastCounter, 600);

    const second = computeLichessBlocks(900, first.nextWatermark, TODAY, NOW);
    assert.strictEqual(second.blocks, 1);
    assert.strictEqual(second.nextWatermark?.lastCounter, 900);
  });

  it('resets baseline on a new day', () => {
    const result = computeLichessBlocks(600, wm({ lastCounter: 1800, syncedDay: '2026-12-20' }), TODAY, NOW);
    assert.strictEqual(result.blocks, 2);
  });
});
