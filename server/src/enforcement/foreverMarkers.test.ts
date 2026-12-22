/**
 * Unit tests for the forever-unblock marker (AdGuard `!` comment line).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  formatForeverMarker,
  isForeverMarkerLine,
  parseForeverMarkers,
  applyForeverMarkers,
  buildMarkerLines,
  stripForeverMarkers,
} from './foreverMarkers.js';
import { blockRuleForClient } from './ruleBuilder.js';

const ts = new Date('2026-12-21T19:00:00.000Z');

describe('Forever-unblock marker format', () => {
  it('formats a marker line with the client name and ISO timestamp', () => {
    const line = formatForeverMarker('hh-raiden-ipad', ts);
    assert.strictEqual(line, '! hh:forever-unblock hh-raiden-ipad 2026-12-21T19:00:00.000Z');
    assert.ok(isForeverMarkerLine(line));
  });

  it('recognizes marker lines and ignores ordinary rules', () => {
    assert.ok(isForeverMarkerLine(formatForeverMarker('hh-a', ts)));
    assert.ok(!isForeverMarkerLine('||*$client=hh-raiden-ipad'));
    assert.ok(!isForeverMarkerLine('@@||khanacademy.org^$client=hh-raiden-ipad'));
  });

  it('round-trips markers through parseForeverMarkers', () => {
    const rules = [
      formatForeverMarker('hh-raiden-ipad', ts),
      formatForeverMarker('hh-raiden-phone', new Date('2026-12-21T20:00:00.000Z')),
    ];
    const markers = parseForeverMarkers(rules);
    assert.strictEqual(markers.size, 2);
    assert.strictEqual(markers.get('hh-raiden-ipad'), formatForeverMarker('hh-raiden-ipad', ts));
    assert.strictEqual(markers.get('hh-raiden-phone'), formatForeverMarker('hh-raiden-phone', new Date('2026-12-21T20:00:00.000Z')));
  });

  it('ignores malformed marker lines', () => {
    const markers = parseForeverMarkers(['! hh:forever-unblock', '! hh:forever-unblock ', '||*$client=hh-a']);
    assert.strictEqual(markers.size, 0);
  });
});

describe('applyForeverMarkers — honoring markers on push', () => {
  const knownClients = new Set(['hh-raiden-ipad', 'hh-raiden-phone']);

  it('suppresses the block rule for a marked, non-force-blocked client', () => {
    const desired = [
      '@@||khanacademy.org^$client=hh-raiden-ipad',
      blockRuleForClient('hh-raiden-ipad'),
      blockRuleForClient('hh-raiden-phone'),
    ];
    const live = [formatForeverMarker('hh-raiden-ipad', ts)];
    const result = applyForeverMarkers(desired, live, {
      knownClients,
      forceBlockedClients: new Set(),
    });
    // Block rule for the marked client is gone; the marker line is kept.
    assert.ok(!result.includes(blockRuleForClient('hh-raiden-ipad')));
    assert.ok(result.includes(blockRuleForClient('hh-raiden-phone')));
    assert.ok(result.includes(formatForeverMarker('hh-raiden-ipad', ts)));
    assert.ok(result.includes('@@||khanacademy.org^$client=hh-raiden-ipad'));
  });

  it('lets force-blackout win: marker dropped, block rule kept', () => {
    const desired = [blockRuleForClient('hh-raiden-ipad')];
    const live = [formatForeverMarker('hh-raiden-ipad', ts)];
    const result = applyForeverMarkers(desired, live, {
      knownClients,
      forceBlockedClients: new Set(['hh-raiden-ipad']),
    });
    assert.ok(result.includes(blockRuleForClient('hh-raiden-ipad')));
    assert.ok(!result.includes(formatForeverMarker('hh-raiden-ipad', ts)));
  });

  it('drops stale markers for clients this instance does not know', () => {
    const desired = [blockRuleForClient('hh-raiden-phone')];
    const live = [formatForeverMarker('hh-old-device', ts)];
    const result = applyForeverMarkers(desired, live, {
      knownClients,
      forceBlockedClients: new Set(),
    });
    assert.ok(!result.includes(formatForeverMarker('hh-old-device', ts)));
    assert.ok(result.includes(blockRuleForClient('hh-raiden-phone')));
  });

  it('preserves whitelist rules and is idempotent', () => {
    const desired = [
      '@@||khanacademy.org^$client=hh-raiden-ipad',
      blockRuleForClient('hh-raiden-ipad'),
    ];
    const live = [formatForeverMarker('hh-raiden-ipad', ts)];
    const first = applyForeverMarkers(desired, live, { knownClients, forceBlockedClients: new Set() });
    const second = applyForeverMarkers(first, live, { knownClients, forceBlockedClients: new Set() });
    assert.deepStrictEqual(first, second);
    assert.strictEqual(first.length, 2); // whitelist + marker, no block rule
  });

  it('does not mutate the input arrays', () => {
    const desired = [blockRuleForClient('hh-raiden-ipad')];
    const live = [formatForeverMarker('hh-raiden-ipad', ts)];
    const desiredCopy = [...desired];
    const liveCopy = [...live];
    applyForeverMarkers(desired, live, { knownClients, forceBlockedClients: new Set() });
    assert.deepStrictEqual(desired, desiredCopy);
    assert.deepStrictEqual(live, liveCopy);
  });

  it('de-duplicates repeated markers for the same client', () => {
    const desired = [blockRuleForClient('hh-raiden-phone')];
    const live = [
      formatForeverMarker('hh-raiden-ipad', ts),
      formatForeverMarker('hh-raiden-ipad', ts),
    ];
    const result = applyForeverMarkers(desired, live, { knownClients, forceBlockedClients: new Set() });
    const markerCount = result.filter((r) => r.startsWith('! hh:forever-unblock')).length;
    assert.strictEqual(markerCount, 1);
  });
});

describe('buildMarkerLines — asserting markers on forever bypass', () => {
  it('builds one marker line per client, sorted', () => {
    const lines = buildMarkerLines(['hh-raiden-phone', 'hh-raiden-ipad'], ts);
    assert.strictEqual(lines.length, 2);
    assert.ok(lines[0] < lines[1]); // sorted
    assert.ok(lines.every((l) => isForeverMarkerLine(l)));
  });

  it('preserves an existing marker instead of duplicating it', () => {
    const existing = formatForeverMarker('hh-raiden-ipad', new Date('2026-01-01T00:00:00.000Z'));
    const lines = buildMarkerLines(['hh-raiden-ipad'], ts, [existing]);
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0], existing); // original timestamp kept
  });

  it('asserts a marker for a client that has none yet', () => {
    const lines = buildMarkerLines(['hh-raiden-phone'], ts, ['||*$client=hh-raiden-ipad']);
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0], formatForeverMarker('hh-raiden-phone', ts));
  });
});

describe('stripForeverMarkers — force-blackout cleanup', () => {
  it('removes every marker line and keeps the rest', () => {
    const rules = [
      '@@||khanacademy.org^$client=hh-raiden-ipad',
      formatForeverMarker('hh-raiden-ipad', ts),
      blockRuleForClient('hh-raiden-phone'),
      formatForeverMarker('hh-raiden-phone', ts),
    ];
    const result = stripForeverMarkers(rules);
    assert.deepStrictEqual(result, [
      '@@||khanacademy.org^$client=hh-raiden-ipad',
      blockRuleForClient('hh-raiden-phone'),
    ]);
  });

  it('does not mutate the input array', () => {
    const rules = [formatForeverMarker('hh-raiden-ipad', ts), blockRuleForClient('hh-raiden-ipad')];
    const copy = [...rules];
    stripForeverMarkers(rules);
    assert.deepStrictEqual(rules, copy);
  });
});