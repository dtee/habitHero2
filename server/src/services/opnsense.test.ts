import { describe, it } from 'node:test';
import assert from 'node:assert';
import { findMacForIp, parseArpEntries, parseDhcpLeases } from './opnsense.js';

describe('OPNsense ARP parsing', () => {
  it('normalizes valid entries and skips malformed rows', () => {
    const entries = parseArpEntries([
      { ip: '10.22.33.140', mac: '44:67:52:03:DF:8B', hostname: 'raiden-laptop', intf: 'lan' },
      { ip: 'not-an-ip', mac: '44:67:52:03:df:8b' },
      { ip: '10.22.33.141', mac: 'bad' },
      { ip: '10.22.33.142', mac: 'aa-bb-cc-dd-ee-ff', hostname: '?', expired: true, permanent: false },
    ]);
    assert.strictEqual(entries.length, 2);
    assert.deepStrictEqual(entries[0], {
      ip: '10.22.33.140',
      mac: '44:67:52:03:df:8b',
      hostname: 'raiden-laptop',
      intf: 'lan',
      expired: false,
      permanent: false,
    });
    assert.strictEqual(entries[1].hostname, null);
    assert.strictEqual(entries[1].mac, 'aa:bb:cc:dd:ee:ff');
  });

  it('accepts a { response: [...] } wrapper', () => {
    const entries = parseArpEntries({
      response: [{ ip: '10.0.0.5', mac: 'AA:BB:CC:DD:EE:01' }],
    });
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].mac, 'aa:bb:cc:dd:ee:01');
  });

  it('finds the exact IPv4 MAC and ignores expired rows', () => {
    const entries = parseArpEntries([
      { ip: '10.0.0.5', mac: 'aa:bb:cc:dd:ee:01', expired: true },
      { ip: '10.0.0.5', mac: 'aa:bb:cc:dd:ee:02', expired: false, permanent: false },
      { ip: '10.0.0.5', mac: 'aa:bb:cc:dd:ee:03', expired: false, permanent: true },
      { ip: '10.0.0.6', mac: 'aa:bb:cc:dd:ee:04' },
    ]);
    assert.strictEqual(findMacForIp(entries, '10.0.0.5'), 'aa:bb:cc:dd:ee:03');
    assert.strictEqual(findMacForIp(entries, '10.0.0.6'), 'aa:bb:cc:dd:ee:04');
    assert.strictEqual(findMacForIp(entries, '10.0.0.99'), null);
    assert.strictEqual(findMacForIp(entries, 'not-an-ip'), null);
  });
});

describe('OPNsense DHCP lease parsing', () => {
  it('normalizes static and dynamic lease rows from searchLease', () => {
    const leases = parseDhcpLeases({
      rows: [
        { address: '10.22.33.7', mac: 'BC-24-11-B5-BE-2F', hostname: 'deb1', type: 'static' },
        { address: '10.22.33.50', mac: 'aa:bb:cc:dd:ee:01', hostname: '', type: 'dynamic' },
        { address: 'bad', mac: 'aa:bb:cc:dd:ee:02', type: 'static' },
        { address: '10.22.33.51', mac: '', type: 'static' },
      ],
    });
    assert.deepStrictEqual(leases, [
      { ip: '10.22.33.7', mac: 'bc:24:11:b5:be:2f', hostname: 'deb1', type: 'static' },
      { ip: '10.22.33.50', mac: 'aa:bb:cc:dd:ee:01', hostname: null, type: 'dynamic' },
    ]);
  });
});
