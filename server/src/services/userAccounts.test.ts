/**
 * Unit tests for per-user account validation and secret handling.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  normalizeProvider,
  normalizeLabel,
  normalizeIdentifier,
  normalizeSecretForProvider,
  parseKhanCookies,
  sanitizeAccount,
  type UserAccountRow,
} from './userAccounts.js';

describe('User account validation', () => {
  it('normalizes provider slugs to lowercase', () => {
    assert.strictEqual(normalizeProvider(' KeyBr '), 'keybr');
    assert.strictEqual(normalizeProvider('khan_academy'), 'khan_academy');
  });

  it('rejects invalid provider slugs', () => {
    assert.strictEqual(normalizeProvider(''), null);
    assert.strictEqual(normalizeProvider('has space'), null);
    assert.strictEqual(normalizeProvider('keybr/profile'), null);
    assert.strictEqual(normalizeProvider('x'.repeat(41)), null);
  });

  it('validates provider-specific identifiers', () => {
    assert.strictEqual(
      normalizeIdentifier('keybr', ' https://www.keybr.com/profile/v28cjh9 '),
      'https://www.keybr.com/profile/v28cjh9'
    );
    assert.strictEqual(normalizeIdentifier('keybr', 'not-a-url'), null);
    assert.strictEqual(normalizeIdentifier('khan_academy', 'raiden_learner'), 'raiden_learner');
    assert.strictEqual(normalizeIdentifier('khan_academy', 'https://www.khanacademy.org/profile/kaid_123'), 'https://www.khanacademy.org/profile/kaid_123');
    assert.strictEqual(normalizeIdentifier('khan_academy', 'javascript:alert(1)'), null);
    assert.strictEqual(normalizeIdentifier('lichess', 'Raiden_Player'), 'Raiden_Player');
    assert.strictEqual(normalizeIdentifier('lichess', 'bad name'), null);
    assert.strictEqual(normalizeIdentifier('lichess', 'x'), null);
  });

  it('trims labels and caps their length', () => {
    assert.strictEqual(normalizeLabel('  Keybr profile  '), 'Keybr profile');
    assert.strictEqual(normalizeLabel(''), null);
    assert.strictEqual(normalizeLabel('x'.repeat(200))?.length, 120);
  });

  it('parses cookie arrays and storage-state objects', () => {
    const array = parseKhanCookies(JSON.stringify([
      { name: 'KAID', value: 'abc', domain: '.khanacademy.org', path: '/', secure: true },
    ]));
    assert.deepStrictEqual(array, [
      { name: 'KAID', value: 'abc', domain: '.khanacademy.org', path: '/', secure: true },
    ]);

    const state = parseKhanCookies(JSON.stringify({
      cookies: [{ name: 'KAID', value: 'abc', url: 'https://www.khanacademy.org' }],
    }));
    assert.ok(state && state.length === 1);
    assert.strictEqual(state[0].url, 'https://www.khanacademy.org');
  });

  it('rejects malformed Khan cookies', () => {
    assert.strictEqual(parseKhanCookies('not json'), null);
    assert.strictEqual(parseKhanCookies('[]'), null);
    assert.strictEqual(parseKhanCookies(JSON.stringify([{ name: 'x' }])), null);
  });

  it('accepts a raw Cookie header or copied cURL command', () => {
    const fromHeader = parseKhanCookies('KAID=abc%3D; ka_sessionid=xyz; empty=');
    assert.ok(fromHeader && fromHeader.length === 3);
    assert.deepStrictEqual(fromHeader[0], {
      name: 'KAID',
      value: 'abc%3D',
      domain: '.khanacademy.org',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    });
    assert.strictEqual(fromHeader[2].value, '');

    const labeled = parseKhanCookies('Cookie: KAID=abc; x=y');
    assert.ok(labeled && labeled.length === 2);

    const fromCurl = parseKhanCookies(
      "curl 'https://www.khanacademy.org/profile/me/progress' -H 'cookie: KAID=abc; sec=1'"
    );
    assert.ok(fromCurl && fromCurl.length === 2);
    assert.strictEqual(fromCurl[0].name, 'KAID');
    assert.strictEqual(fromCurl[1].name, 'sec');
  });

  it('normalizes provider secrets and reports errors', () => {
    const ok = normalizeSecretForProvider('khan_academy', JSON.stringify([
      { name: 'KAID', value: 'abc', domain: '.khanacademy.org' },
    ]));
    assert.ok(ok.value && !ok.error);
    assert.strictEqual(parseKhanCookies(ok.value!)?.length, 1);

    const header = normalizeSecretForProvider('khan_academy', '  KAID=abc; sec=1  ');
    assert.ok(header.value && !header.error);
    assert.strictEqual(parseKhanCookies(header.value!)?.length, 2);

    const bad = normalizeSecretForProvider('khan_academy', '[{"name":"x"}]');
    assert.strictEqual(bad.value, null);
    assert.ok(bad.error);

    assert.deepStrictEqual(normalizeSecretForProvider('keybr', '  '), { value: null });
    assert.deepStrictEqual(normalizeSecretForProvider('keybr', ' token '), { value: 'token' });
  });

  it('sanitizes accounts without returning the secret', () => {
    const row: UserAccountRow = {
      id: 'acc-1',
      user_id: 'user-1',
      provider: 'khan_academy',
      label: 'School Khan',
      identifier: 'raiden_learner',
      secret_encrypted: 'v1:encrypted',
      is_active: true,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const safe = sanitizeAccount(row);
    assert.strictEqual(safe.hasSecret, true);
    assert.ok(!('secret_encrypted' in safe));
    assert.ok(!JSON.stringify(safe).includes('encrypted'));
  });
});
