/**
 * Unit tests for per-user link validation.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { normalizeProvider, normalizeLabel, normalizeLinkUrl } from './userLinks.js';

describe('User link validation', () => {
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

  it('accepts http and https profile links', () => {
    assert.strictEqual(
      normalizeLinkUrl(' https://www.keybr.com/profile/v28cjh9 '),
      'https://www.keybr.com/profile/v28cjh9'
    );
    assert.strictEqual(normalizeLinkUrl('http://example.com/u/1'), 'http://example.com/u/1');
  });

  it('rejects non-http links and garbage', () => {
    assert.strictEqual(normalizeLinkUrl('javascript:alert(1)'), null);
    assert.strictEqual(normalizeLinkUrl('ftp://example.com/file'), null);
    assert.strictEqual(normalizeLinkUrl('not a url'), null);
    assert.strictEqual(normalizeLinkUrl(''), null);
  });

  it('trims labels and caps their length', () => {
    assert.strictEqual(normalizeLabel('  Keybr profile  '), 'Keybr profile');
    assert.strictEqual(normalizeLabel(''), null);
    assert.strictEqual(normalizeLabel('x'.repeat(200))?.length, 120);
  });
});
