/**
 * Unit tests for the unified work line-item projection (specs/spec.md §7.1).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { normalizeWorkItem, type WorkItemRow } from './workItems.js';

function row(overrides: Partial<WorkItemRow> = {}): WorkItemRow {
  return {
    id: 'sub-1',
    user_id: 'user-1',
    user_name: 'Raiden',
    work_type_id: 'wt-1',
    work_type_name: 'Math Problems',
    unit_label: 'problem',
    work_type_active: true,
    units_claimed: '3',
    credits_calculated: 3,
    credits_awarded: null,
    status: 'PENDING',
    source: 'MANUAL',
    notes: 'did fractions',
    review_note: null,
    submitted_at: new Date('2026-12-22T18:00:00Z'),
    reviewed_at: null,
    review_flag: false,
    user_account_id: null,
    evidence_json: null,
    account_provider: null,
    account_label: null,
    account_identifier: null,
    work_date: '2026-12-22',
    day: '2026-12-22',
    ...overrides,
  };
}

describe('Unified work line item — status derivation', () => {
  it('manual pending is Pending and editable/cancellable', () => {
    const item = normalizeWorkItem(row());
    assert.strictEqual(item.status, 'Pending');
    assert.strictEqual(item.sourceKind, 'manual');
    assert.strictEqual(item.sourceLabel, 'Manual');
    assert.strictEqual(item.creditsAwarded, 0);
    assert.strictEqual(item.canEdit, true);
    assert.strictEqual(item.canCancel, true);
    assert.strictEqual(item.canResubmit, false);
  });

  it('auto approved with no parent review is Auto-credited', () => {
    const item = normalizeWorkItem(
      row({
        source: 'AUTO_SCRIPT',
        status: 'APPROVED',
        reviewed_at: null,
        credits_calculated: 10,
        credits_awarded: 10,
        account_provider: 'khan_academy',
      })
    );
    assert.strictEqual(item.status, 'Auto-credited');
    assert.strictEqual(item.statusKey, 'auto_credited');
    assert.strictEqual(item.sourceLabel, 'Khan Academy');
    assert.strictEqual(item.canEdit, false);
    assert.strictEqual(item.canCancel, false);
  });

  it('auto approved by a parent with same credits is Approved, not Auto-credited', () => {
    const item = normalizeWorkItem(
      row({
        source: 'AUTO_SCRIPT',
        status: 'APPROVED',
        reviewed_at: new Date('2026-12-22T19:00:00Z'),
        credits_calculated: 4,
        credits_awarded: 4,
      })
    );
    assert.strictEqual(item.status, 'Approved');
  });

  it('awarded different from calculated is Adjusted and not resubmittable', () => {
    const item = normalizeWorkItem(
      row({
        status: 'APPROVED',
        reviewed_at: new Date('2026-12-22T19:00:00Z'),
        credits_calculated: 10,
        credits_awarded: 6,
        review_note: 'Partial credit',
      })
    );
    assert.strictEqual(item.status, 'Adjusted');
    assert.strictEqual(item.creditsCalculated, 10);
    assert.strictEqual(item.creditsAwarded, 6);
    assert.strictEqual(item.parentNote, 'Partial credit');
    assert.strictEqual(item.canResubmit, false);
  });

  it('rejected stays visible with note and can be resubmitted', () => {
    const item = normalizeWorkItem(
      row({
        status: 'REJECTED',
        reviewed_at: new Date('2026-12-22T19:00:00Z'),
        review_note: 'Not completed',
      })
    );
    assert.strictEqual(item.status, 'Rejected');
    assert.strictEqual(item.creditsAwarded, 0);
    assert.strictEqual(item.canResubmit, true);
    assert.strictEqual(item.parentNote, 'Not completed');
  });

  it('zero-credit auto item exposes its explanation', () => {
    const item = normalizeWorkItem(
      row({
        source: 'AUTO_SCRIPT',
        status: 'APPROVED',
        credits_calculated: 8,
        credits_awarded: 0,
        evidence_json: { zero_credit_reason: 'Daily limit reached — no credits added' },
      })
    );
    assert.strictEqual(item.status, 'Auto-credited');
    assert.strictEqual(item.creditsAwarded, 0);
    assert.match(item.zeroCreditReason ?? '', /Daily limit reached/);
  });
});

describe('Unified work line item — edit rules and privacy', () => {
  it('pending manual item of an inactive work type can be cancelled but not edited', () => {
    const item = normalizeWorkItem(row({ work_type_active: false }));
    assert.strictEqual(item.canEdit, false);
    assert.strictEqual(item.canCancel, true);
  });

  it('auto-pending item cannot be edited or cancelled by the user', () => {
    const item = normalizeWorkItem(
      row({ source: 'AUTO_SCRIPT', status: 'PENDING', work_type_active: true })
    );
    assert.strictEqual(item.canEdit, false);
    assert.strictEqual(item.canCancel, false);
  });

  it('soft_review flag and reason are projected', () => {
    const item = normalizeWorkItem(row({ source: 'AUTO_SCRIPT', review_flag: true }));
    assert.strictEqual(item.reviewFlag, true);
    assert.match(item.reviewReason ?? '', /review threshold/i);
  });

  it('strips raw source details unless explicitly requested for parents', () => {
    const base = row({
      source: 'AUTO_SCRIPT',
      status: 'APPROVED',
      credits_awarded: 2,
      account_provider: 'keybr',
      account_label: 'Home profile',
      account_identifier: 'https://keybr.com/profile/x',
      user_account_id: 'acct-1',
      evidence_json: { sessionId: 'raw-1' },
    });
    const userView = normalizeWorkItem(base);
    assert.ok(!('sourceDetails' in userView));
    const parentView = normalizeWorkItem(base, { includeSourceDetails: true, includeUser: true });
    assert.strictEqual(parentView.sourceDetails?.accountIdentifier, 'https://keybr.com/profile/x');
    assert.strictEqual(parentView.sourceDetails?.evidence?.sessionId, 'raw-1');
    assert.strictEqual(parentView.userName, 'Raiden');
    assert.strictEqual(parentView.sourceLabel, 'Keybr');
  });
});
