import { describe, it } from 'node:test';
import assert from 'node:assert';
import { planDeviceAdguardStates, type DeviceStateInput } from './deviceStateSync.js';

const device = (over: Partial<DeviceStateInput>): DeviceStateInput => ({
  id: 'd1',
  name: 'Device One',
  adguard_client_name: 'hh-device-one',
  adguard_state: null,
  ...over,
});

describe('Sync State from AdGuard planning', () => {
  it('sets blocked when the client catch-all block rule is present', () => {
    const plan = planDeviceAdguardStates(
      ['@@||khanacademy.org^$client=hh-device-one', '||*$client=hh-device-one'],
      [device({})]
    );
    assert.strictEqual(plan.devices[0].state, 'blocked');
    assert.strictEqual(plan.blocked, 1);
    assert.strictEqual(plan.updated, 1);
  });

  it('sets unlocked when only whitelist or other clients rules exist', () => {
    const plan = planDeviceAdguardStates(
      ['@@||khanacademy.org^$client=hh-device-one', '||*$client=hh-other-device'],
      [device({})]
    );
    assert.strictEqual(plan.devices[0].state, 'unlocked');
    assert.strictEqual(plan.unlocked, 1);
  });

  it('counts unchanged devices without marking them updated', () => {
    const plan = planDeviceAdguardStates(
      ['||*$client=hh-device-one'],
      [device({ adguard_state: 'blocked' })]
    );
    assert.strictEqual(plan.updated, 0);
    assert.strictEqual(plan.unchanged, 1);
    assert.strictEqual(plan.devices[0].changed, false);
  });

  it('handles mixed states for multiple devices', () => {
    const plan = planDeviceAdguardStates(
      ['||*$client=hh-a'],
      [
        device({ id: 'a', name: 'A', adguard_client_name: 'hh-a' }),
        device({ id: 'b', name: 'B', adguard_client_name: 'hh-b', adguard_state: 'unlocked' }),
      ]
    );
    assert.strictEqual(plan.blocked, 1);
    assert.strictEqual(plan.unlocked, 1);
    assert.strictEqual(plan.updated, 1);
    assert.strictEqual(plan.unchanged, 1);
  });
});
