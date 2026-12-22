/**
 * Unit tests for the enforcement scheduler cron expression builder.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { buildCadenceCron } from './scheduler.js';

describe('Enforcement cadence cron expression', () => {
  it('fires every minute for a 1-minute cadence', () => {
    assert.strictEqual(buildCadenceCron(1), '* * * * * *');
  });

  it('fires every N minutes for a whole-minute cadence', () => {
    assert.strictEqual(buildCadenceCron(5), '0 */5 * * * *');
    assert.strictEqual(buildCadenceCron(30), '0 */30 * * * *');
    assert.strictEqual(buildCadenceCron(10), '0 */10 * * * *');
  });

  it('clamps cadence to the expressible range [1, 60]', () => {
    assert.strictEqual(buildCadenceCron(0), '* * * * * *');
    assert.strictEqual(buildCadenceCron(-5), '* * * * * *');
    assert.strictEqual(buildCadenceCron(5000), '0 */60 * * * *');
  });

  it('rounds fractional minutes', () => {
    assert.strictEqual(buildCadenceCron(2.6), '0 */3 * * * *');
  });
});
