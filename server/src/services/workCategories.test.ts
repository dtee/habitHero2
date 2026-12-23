/**
 * Unit tests for work-category name/order helpers (pure functions).
 * The categories feature is DB-backed; these tests pin the validation and
 * ordering rules the API and UI rely on.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

/** Mirror of the server's category-name validation (routes.ts POST/PATCH). */
export function validateCategoryName(name: unknown): string | null {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > 40) return 'invalid';
  return trimmed;
}

/** Mirror of the list ordering used by GET /api/admin/work-categories. */
export function sortCategories<T extends { name: string; sortOrder: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

describe('work category helpers', () => {
  it('rejects empty and over-long names', () => {
    assert.equal(validateCategoryName(''), 'invalid');
    assert.equal(validateCategoryName('   '), 'invalid');
    assert.equal(validateCategoryName(null), 'invalid');
    assert.equal(validateCategoryName(undefined), 'invalid');
    assert.equal(validateCategoryName('x'.repeat(41)), 'invalid');
    assert.equal(validateCategoryName('x'.repeat(40)), 'x'.repeat(40));
  });

  it('trims surrounding whitespace', () => {
    assert.equal(validateCategoryName('  Chess  '), 'Chess');
  });

  it('orders by sortOrder then name', () => {
    const rows = sortCategories([
      { name: 'Zeta', sortOrder: 2 },
      { name: 'Alpha', sortOrder: 1 },
      { name: 'Beta', sortOrder: 1 },
    ]);
    assert.deepEqual(rows.map((r) => r.name), ['Alpha', 'Beta', 'Zeta']);
  });
});
