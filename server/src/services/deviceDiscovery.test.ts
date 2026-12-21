import { describe, it } from 'node:test';
import assert from 'node:assert';
import { planSightingDevice, type MatchCandidateRow } from './deviceDiscovery.js';

const device = (over: Partial<MatchCandidateRow>): MatchCandidateRow => ({
  id: 'd1',
  user_id: 'u1',
  mac_address: 'aa:bb:cc:dd:ee:01',
  ip_address: '10.0.0.5',
  ...over,
});

describe('Login sighting device matching', () => {
  it('creates a device when no candidate matches', () => {
    const d = planSightingDevice({ userId: 'u1', mac: null });
    assert.strictEqual(d.action, 'create');
  });

  it('updates the same user device matched by MAC and can set a missing MAC', () => {
    const d = planSightingDevice({
      userId: 'u1',
      mac: 'aa:bb:cc:dd:ee:02',
      byUserIp: device({ mac_address: null }),
    });
    assert.deepStrictEqual(d, {
      action: 'update',
      targetDeviceId: 'd1',
      claimOwner: false,
      setMac: 'aa:bb:cc:dd:ee:02',
    });
  });

  it('never steals a device owned by another user', () => {
    const d = planSightingDevice({
      userId: 'u2',
      mac: 'aa:bb:cc:dd:ee:01',
      byMac: device({ user_id: 'u1' }),
    });
    assert.strictEqual(d.action, 'conflict');
    if (d.action === 'conflict') assert.strictEqual(d.targetDeviceId, 'd1');
  });

  it('claims an unowned device matched by IP or MAC', () => {
    const d = planSightingDevice({
      userId: 'u2',
      mac: 'aa:bb:cc:dd:ee:01',
      byUnownedIp: device({ user_id: null }),
    });
    assert.deepStrictEqual(d, {
      action: 'update',
      targetDeviceId: 'd1',
      claimOwner: true,
      setMac: 'aa:bb:cc:dd:ee:01',
    });
  });

  it('reports a conflict instead of overwriting a different stored MAC', () => {
    const d = planSightingDevice({
      userId: 'u1',
      mac: 'aa:bb:cc:dd:ee:99',
      byUserIp: device({ mac_address: 'aa:bb:cc:dd:ee:01' }),
    });
    assert.strictEqual(d.action, 'conflict');
  });

  it('prefers a MAC match over an IP match', () => {
    const d = planSightingDevice({
      userId: 'u1',
      mac: 'aa:bb:cc:dd:ee:01',
      byMac: device({ id: 'mac-match' }),
      byUserIp: device({ id: 'ip-match' }),
    });
    assert.strictEqual(d.action, 'update');
    if (d.action === 'update') assert.strictEqual(d.targetDeviceId, 'mac-match');
  });
});
