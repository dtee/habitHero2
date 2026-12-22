/**
 * Unit tests for the enforcement cadence setting parser.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parseEnforcementCadence } from './settings.js';

describe('Enforcement cadence parsing', () => {
  it('defaults to 5 minutes for missing or empty values', () => {
    assert.strictEqual(parseEnforcementCadence(undefined), 5);
    assert.strictEqual(parseEnforcementCadence(''), 5);
    assert.strictEqual(parseEnforcementCadence('   '), 5);
  });

  it('defaults to 5 minutes for non-numeric or non-positive values', () => {
    assert.strictEqual(parseEnforcementCadence('abc'), 5);
    assert.strictEqual(parseEnforcementCadence('0'), 5);
    assert.strictEqual(parseEnforcementCadence('-3'), 5);
  });

  it('parses valid minute values', () => {
    assert.strictEqual(parseEnforcementCadence('10'), 10);
    assert.strictEqual(parseEnforcementCadence(' 5 '), 5);
    assert.strictEqual(parseEnforcementCadence('30'), 30);
  });

  it('clamps to the supported range [1, 1440]', () => {
    assert.strictEqual(parseEnforcementCadence('0.4'), 1);
    assert.strictEqual(parseEnforcementCadence('5000'), 1440);
  });

  it('rounds fractional minutes', () => {
    assert.strictEqual(parseEnforcementCadence('2.6'), 3);
    assert.strictEqual(parseEnforcementCadence('7.4'), 7);
  });
});
