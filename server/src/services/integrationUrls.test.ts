/**
 * Unit tests for integration URL handling and connectivity ping paths.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  normalizeAdGuardBaseUrl,
  normalizeOpnsenseBaseUrl,
  OPNSENSE_PING_PATH,
} from './integrationUrls.js';

describe('integration URL helpers', () => {
  it('normalizes AdGuard URLs with trailing slash or /control suffix', () => {
    assert.strictEqual(normalizeAdGuardBaseUrl('https://adguard.toptee.win/'), 'https://adguard.toptee.win');
    assert.strictEqual(normalizeAdGuardBaseUrl('https://adguard.toptee.win/control/'), 'https://adguard.toptee.win');
    assert.strictEqual(normalizeAdGuardBaseUrl(' http://10.22.33.2 '), 'http://10.22.33.2');
  });

  it('normalizes OPNsense base URLs without trailing slash', () => {
    assert.strictEqual(normalizeOpnsenseBaseUrl('https://opnsense.toptee.win/'), 'https://opnsense.toptee.win');
    assert.strictEqual(normalizeOpnsenseBaseUrl(' https://opnsense.toptee.win '), 'https://opnsense.toptee.win');
  });

  it('pings an OPNsense endpoint that exists (not /api/core/version)', () => {
    assert.strictEqual(OPNSENSE_PING_PATH, '/api/core/firmware/status');
  });
});
