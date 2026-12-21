import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  classifyIp,
  deviceSlug,
  generateClientName,
  isManagedClientName,
  normalizeIp,
  normalizeMac,
} from './deviceIdentity.js';

describe('IP classification', () => {
  it('normalizes IPv4-mapped IPv6 and rejects invalid values', () => {
    assert.strictEqual(normalizeIp('::ffff:10.22.33.140'), '10.22.33.140');
    assert.strictEqual(normalizeIp(' 10.22.33.140 '), '10.22.33.140');
    assert.strictEqual(normalizeIp('not-an-ip'), null);
    assert.strictEqual(normalizeIp(''), null);
  });

  it('classifies RFC1918 IPv4 as internal LAN', () => {
    for (const ip of ['10.0.0.1', '172.16.0.5', '172.31.255.1', '192.168.1.20']) {
      const c = classifyIp(ip);
      assert.strictEqual(c?.scope, 'internal');
      assert.strictEqual(c?.isLan, true);
      assert.strictEqual(c?.isLoopback, false);
    }
  });

  it('classifies loopback separately and never as LAN', () => {
    for (const ip of ['127.0.0.1', '127.10.20.30', '::1']) {
      const c = classifyIp(ip);
      assert.strictEqual(c?.scope, 'internal');
      assert.strictEqual(c?.isLoopback, true);
      assert.strictEqual(c?.isLan, false);
    }
  });

  it('classifies public IPv4 and non-loopback IPv6 as external', () => {
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '2001:db8::1', 'fd00::1']) {
      const c = classifyIp(ip);
      assert.strictEqual(c?.scope, 'external');
      assert.strictEqual(c?.isLan, false);
      assert.strictEqual(c?.isLoopback, false);
    }
  });
});

describe('MAC, device slug, and AdGuard client names', () => {
  it('normalizes MAC separators and case', () => {
    assert.strictEqual(normalizeMac('44:67:52:03:DF:8B'), '44:67:52:03:df:8b');
    assert.strictEqual(normalizeMac('44-67-52-03-df-8b'), '44:67:52:03:df:8b');
    assert.strictEqual(normalizeMac('44675203df8b'), '44:67:52:03:df:8b');
    assert.strictEqual(normalizeMac('44:67:52:03:df'), null);
    assert.strictEqual(normalizeMac('nope'), null);
  });

  it('sanitizes device names for use in $client rules', () => {
    assert.strictEqual(deviceSlug("Raiden's iPad!"), 'raiden-s-ipad');
    assert.strictEqual(deviceSlug('   '), 'device');
    assert.strictEqual(deviceSlug('A'.repeat(100)).length, 40);
  });

  it('generates unique hh- client names with numeric suffixes', () => {
    assert.strictEqual(generateClientName('Raiden iPad', []), 'hh-raiden-ipad');
    assert.strictEqual(
      generateClientName('Raiden iPad', ['hh-raiden-ipad']),
      'hh-raiden-ipad-2'
    );
    assert.strictEqual(
      generateClientName('Raiden iPad', ['hh-raiden-ipad', 'hh-raiden-ipad-2']),
      'hh-raiden-ipad-3'
    );
    assert.strictEqual(isManagedClientName('hh-raiden-ipad'), true);
    assert.strictEqual(isManagedClientName('manual-client'), false);
  });
});
