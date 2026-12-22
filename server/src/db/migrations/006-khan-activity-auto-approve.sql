-- Auto-approve automated work (Keybr + Khan Academy) and add reward types for
-- Khan Academy Programming and Videos/Walkthroughs/Articles.
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/006-khan-activity-auto-approve.sql
BEGIN;

-- 1. New Khan Academy activity work types ------------------------------------
INSERT INTO work_types
  (name, description, unit_label, credit_per_unit, daily_cap_units, verification_mode, automation_key, auto_approve)
VALUES
  ('Khan Academy — Programming', 'Khan Academy programming sessions and challenges',
   'activity', 2, 8, 'AUTO', 'khan_programming', true),
  ('Khan Academy — Videos & Walkthroughs', 'Khan Academy talkthroughs, videos and articles',
   'activity', 1, 8, 'AUTO', 'khan_learning', true)
ON CONFLICT (name) DO UPDATE SET
  unit_label = EXCLUDED.unit_label,
  credit_per_unit = EXCLUDED.credit_per_unit,
  daily_cap_units = EXCLUDED.daily_cap_units,
  verification_mode = EXCLUDED.verification_mode,
  automation_key = EXCLUDED.automation_key,
  auto_approve = EXCLUDED.auto_approve;

-- 2. Automated work types grant credits immediately on Sync ------------------
UPDATE work_types
   SET auto_approve = true
 WHERE automation_key IN
   ('keybr', 'khan_fractions', 'khan_mult_div', 'khan_word_problems', 'khan_programming', 'khan_learning');

-- 3. Release automated submissions that were waiting for approval ------------
WITH pending AS (
  SELECT ws.id, ws.user_id, ws.credits_calculated
    FROM work_submissions ws
    JOIN work_types wt ON wt.id = ws.work_type_id
   WHERE ws.status = 'PENDING'
     AND ws.source = 'AUTO_SCRIPT'
     AND wt.auto_approve = true
     AND ws.credits_calculated > 0
),
updated AS (
  UPDATE work_submissions ws
     SET status = 'APPROVED',
         reviewed_at = now(),
         review_note = 'Auto-approved after enabling auto-approve for automated work types'
    FROM pending p
   WHERE ws.id = p.id
  RETURNING ws.id
)
INSERT INTO credit_ledger (user_id, delta, reason, submission_id)
SELECT p.user_id,
       p.credits_calculated,
       'Auto-approved submission ' || p.id::text,
       p.id
  FROM pending p
  JOIN updated u ON u.id = p.id
 WHERE NOT EXISTS (
   SELECT 1 FROM credit_ledger l WHERE l.submission_id = p.id
 );

COMMIT;
