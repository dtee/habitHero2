import { describe, it } from 'node:test';
import assert from 'node:assert';
import { planOpnsenseIdentitySync, type IdentitySyncDevice } from './opnsenseIdentitySync.js';

const device = (over: Partial<IdentitySyncDevice>): IdentitySyncDevice => ({
  id: 'd1',
  name: 'Device One',
  mac_address: null,
  ip_address: null,
  ...over,
});

const arp = (ip: string, mac: string, expired = false) => ({
  ip,
  mac,
  hostname: null,
  intf: 'lan',
  expired,
  permanent: false,
});

describe('Sync MAC from OPNsense identity planning', () => {
  it('updates a device IP from OPNsense static lease using its MAC', () => {
    const plan = planOpnsenseIdentitySync(
      [device({ mac_address: 'b8:82:f2:72:b4:8e', ip_address: '10.22.33.200' })],
      {
        arp: [],
        leases: [{ ip: '10.22.33.143', mac: 'b8:82:f2:72:b4:8e', type: 'static', hostname: 'HP' }],
      }
    );
    assert.strictEqual(plan.changes.length, 1);
    assert.strictEqual(plan.changes[0].newIp, '10.22.33.143');
    assert.deepStrictEqual(plan.changes[0].sources, ['IP from static-lease (matched MAC)']);
  });

  it('fills a missing device MAC from OPNsense using its IP', () => {
    const plan = planOpnsenseIdentitySync(
      [device({ ip_address: '10.22.33.7' })],
      {
        arp: [arp('10.22.33.7', 'BC:24:11:B5:BE:2F')],
        leases: [],
      }
    );
    assert.strictEqual(plan.changes.length, 1);
    assert.strictEqual(plan.changes[0].newMac, 'bc:24:11:b5:be:2f');
    assert.deepStrictEqual(plan.changes[0].sources, ['MAC from arp (matched IP)']);
  });

  it('updates a stale MAC from OPNsense when the MAC has no mapping but the IP does', () => {
    const plan = planOpnsenseIdentitySync(
      [device({ mac_address: '44:67:52:03:df:8b', ip_address: '10.22.33.140' })],
      {
        arp: [],
        leases: [{ ip: '10.22.33.140', mac: 'A8:3B:76:0D:FF:D7', type: 'static', hostname: 'rt-lenovo' }],
      }
    );
    assert.strictEqual(plan.changes.length, 1);
    assert.strictEqual(plan.changes[0].newMac, 'a8:3b:76:0d:ff:d7');
    assert.strictEqual(plan.changes[0].newIp, '10.22.33.140');
  });

  it('fills a missing IP from OPNsense ARP using the device MAC', () => {
    const plan = planOpnsenseIdentitySync(
      [device({ mac_address: 'bc:24:11:b5:be:2f' })],
      { arp: [arp('10.22.33.7', 'bc:24:11:b5:be:2f')], leases: [] }
    );
    assert.strictEqual(plan.changes.length, 1);
    assert.strictEqual(plan.changes[0].newIp, '10.22.33.7');
  });

  it('prefers a static lease over ARP when the same MAC resolves to two IPs', () => {
    const plan = planOpnsenseIdentitySync(
      [device({ mac_address: 'bc:24:11:b5:be:2f', ip_address: '10.22.33.99' })],
      {
        arp: [arp('10.22.33.99', 'bc:24:11:b5:be:2f')],
        leases: [{ ip: '10.22.33.7', mac: 'bc:24:11:b5:be:2f', type: 'static', hostname: 'deb1' }],
      }
    );
    assert.strictEqual(plan.changes[0].newIp, '10.22.33.7');
  });

  it('reports an IP conflict instead of stealing another device IP', () => {
    const plan = planOpnsenseIdentitySync(
      [
        device({ id: 'd1', name: 'A', mac_address: 'aa:aa:aa:aa:aa:01', ip_address: '10.22.33.100' }),
        device({ id: 'd2', name: 'B', mac_address: 'aa:aa:aa:aa:aa:02', ip_address: '10.22.33.143' }),
      ],
      {
        arp: [],
        leases: [{ ip: '10.22.33.143', mac: 'aa:aa:aa:aa:aa:01', type: 'static', hostname: 'A' }],
      }
    );
    assert.strictEqual(plan.changes.length, 0);
    const ipConflict = plan.conflicts.find((c) => c.type === 'ip-in-use');
    assert.ok(ipConflict);
    assert.strictEqual(ipConflict.ownedByDeviceId, 'd2');
  });

  it('reports a MAC conflict instead of stealing another device MAC', () => {
    const plan = planOpnsenseIdentitySync(
      [
        device({ id: 'd1', name: 'A', ip_address: '10.22.33.7' }),
        device({ id: 'd2', name: 'B', mac_address: 'bc:24:11:b5:be:2f', ip_address: '10.22.33.8' }),
      ],
      { arp: [arp('10.22.33.7', 'bc:24:11:b5:be:2f')], leases: [] }
    );
    assert.strictEqual(plan.changes.length, 0);
    assert.ok(plan.conflicts.some((c) => c.type === 'mac-in-use'));
    assert.ok(plan.conflicts.some((c) => c.type === 'ip-in-use'));
  });

  it('ignores non-LAN ARP entries and leaves unmapped devices unchanged', () => {
    const plan = planOpnsenseIdentitySync(
      [device({ mac_address: 'aa:aa:aa:aa:aa:01', ip_address: '10.22.33.100' })],
      {
        arp: [arp('76.132.255.250', 'aa:aa:aa:aa:aa:01')],
        leases: [],
      }
    );
    assert.strictEqual(plan.changes.length, 0);
    assert.strictEqual(plan.unchanged, 1);
  });
});
