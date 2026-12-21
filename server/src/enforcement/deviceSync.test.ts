import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  buildDesiredClients,
  computeClientChanges,
  desiredClientIds,
  type DeviceClientRow,
} from './deviceSync.js';

const device = (over: Partial<DeviceClientRow> = {}): DeviceClientRow => ({
  id: 'dev-1',
  name: 'Raiden iPad',
  adguard_client_name: 'hh-raiden-ipad',
  mac_address: '44:67:52:03:df:8b',
  ip_address: '10.22.33.140',
  is_active: true,
  ...over,
});

describe('Desired managed AdGuard clients', () => {
  it('associates the device MAC and internal LAN IP', () => {
    assert.deepStrictEqual(desiredClientIds(device()), [
      '44:67:52:03:df:8b',
      '10.22.33.140',
    ]);
    assert.deepStrictEqual(desiredClientIds(device({ mac_address: null })), ['10.22.33.140']);
    assert.deepStrictEqual(desiredClientIds(device({ mac_address: null, ip_address: null })), []);
  });

  it('does not send loopback or external IPs to AdGuard', () => {
    assert.deepStrictEqual(desiredClientIds(device({ mac_address: null, ip_address: '127.0.0.1' })), []);
    assert.deepStrictEqual(desiredClientIds(device({ mac_address: null, ip_address: '8.8.8.8' })), []);
  });

  it('builds clients only for active, managed, identified devices', () => {
    const desired = buildDesiredClients([
      device(),
      device({ id: 'dev-2', adguard_client_name: 'hh-inactive', is_active: false }),
      device({ id: 'dev-3', adguard_client_name: 'hh-no-id', mac_address: null, ip_address: null }),
      device({ id: 'dev-4', adguard_client_name: 'manual-client' }),
    ]);
    assert.strictEqual(desired.length, 1);
    assert.deepStrictEqual(desired[0].client, {
      name: 'hh-raiden-ipad',
      ids: ['44:67:52:03:df:8b', '10.22.33.140'],
      use_global_settings: true,
      tags: [],
    });
  });
});

describe('AdGuard client diffing', () => {
  const desired = buildDesiredClients([device()]);

  it('adds missing clients, ignores unmanaged clients, and deletes orphans', () => {
    const changes = computeClientChanges(desired, [
      { name: 'manual-client', ids: ['10.0.0.9'] },
      { name: 'hh-old-device', ids: ['10.0.0.4'] },
    ]);
    assert.deepStrictEqual(changes.adds.map((c) => c.client.name), ['hh-raiden-ipad']);
    assert.deepStrictEqual(changes.updates, []);
    assert.deepStrictEqual(changes.deletes.map((c) => c.name), ['hh-old-device']);
  });

  it('updates when IDs or global-settings flag differ', () => {
    const byIds = computeClientChanges(desired, [
      { name: 'hh-raiden-ipad', ids: ['10.22.33.141'], use_global_settings: true },
    ]);
    assert.strictEqual(byIds.updates.length, 1);
    assert.strictEqual(byIds.updates[0].fromName, 'hh-raiden-ipad');
    const bySettings = computeClientChanges(desired, [
      { name: 'hh-raiden-ipad', ids: ['44:67:52:03:df:8b', '10.22.33.140'], use_global_settings: false },
    ]);
    assert.strictEqual(bySettings.updates.length, 1);
  });

  it('renames an existing managed client in place when the device name or IP changes', () => {
    const renamed = computeClientChanges(desired, [
      { name: 'hh-old-ipad-name', ids: ['44:67:52:03:df:8b', '10.22.33.140'], use_global_settings: true },
    ]);
    assert.strictEqual(renamed.adds.length, 0);
    assert.strictEqual(renamed.deletes.length, 0);
    assert.strictEqual(renamed.updates.length, 1);
    assert.strictEqual(renamed.updates[0].fromName, 'hh-old-ipad-name');
    assert.strictEqual(renamed.updates[0].desired.client.name, 'hh-raiden-ipad');

    const movedIp = computeClientChanges(desired, [
      { name: 'hh-old-ipad-name', ids: ['44:67:52:03:df:8b', '10.22.33.141'], use_global_settings: true },
    ]);
    assert.strictEqual(movedIp.updates.length, 1);
    assert.strictEqual(movedIp.deletes.length, 0);
  });

  it('adopts a legacy manual client that owns the same IP or MAC by renaming it in place', () => {
    const adoptedByIp = computeClientChanges(desired, [
      { name: 'rtee-hp', ids: ['10.22.33.140', '44:67:52:03:df:8b'], tags: ['user_child'] },
      { name: 'unrelated-manual', ids: ['10.22.33.200'] },
    ]);
    assert.strictEqual(adoptedByIp.adds.length, 0);
    assert.strictEqual(adoptedByIp.deletes.length, 0);
    assert.strictEqual(adoptedByIp.updates.length, 1);
    assert.strictEqual(adoptedByIp.updates[0].fromName, 'rtee-hp');
    assert.strictEqual(adoptedByIp.updates[0].desired.client.name, 'hh-raiden-ipad');

    const adoptedByMac = computeClientChanges(desired, [
      { name: 'legacy-ipad', ids: ['44:67:52:03:DF:8B', '10.22.33.200'] },
    ]);
    assert.strictEqual(adoptedByMac.adds.length, 0);
    assert.strictEqual(adoptedByMac.updates[0].fromName, 'legacy-ipad');
  });

  it('leaves unrelated manual clients alone and still adds when no client overlaps', () => {
    const changes = computeClientChanges(desired, [
      { name: 'manual-only', ids: ['10.22.33.201', 'aa:bb:cc:dd:ee:ff'] },
    ]);
    assert.strictEqual(changes.adds.length, 1);
    assert.strictEqual(changes.updates.length, 0);
    assert.strictEqual(changes.deletes.length, 0);
  });

  it('clears stale tags on an existing managed client', () => {
    const changes = computeClientChanges(desired, [
      {
        name: 'hh-raiden-ipad',
        ids: ['44:67:52:03:df:8b', '10.22.33.140'],
        use_global_settings: true,
        tags: ['user_child'],
      },
    ]);
    assert.strictEqual(changes.updates.length, 1);
    assert.strictEqual(changes.updates[0].fromName, 'hh-raiden-ipad');
  });

  it('reports no changes when the live managed client matches', () => {
    const changes = computeClientChanges(desired, [
      { name: 'hh-raiden-ipad', ids: ['10.22.33.140', '44:67:52:03:df:8b'], use_global_settings: true },
      { name: 'hh-other', ids: ['10.0.0.8'] },
    ]);
    assert.strictEqual(changes.adds.length, 0);
    assert.strictEqual(changes.updates.length, 0);
    assert.deepStrictEqual(changes.deletes.map((c) => c.name), ['hh-other']);
  });
});
