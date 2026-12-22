-- Lichess: auto-approve chess, pay 1 credit per minute, and reward solved
-- puzzles at 1 credit per puzzle (cap 10/day).
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/007-lichess-minutes-puzzles.sql
BEGIN;

-- 1. New Lichess puzzle work type -------------------------------------------
INSERT INTO work_types
  (name, description, unit_label, credit_per_unit, daily_cap_units, verification_mode, automation_key, auto_approve)
VALUES
  ('Chess Puzzles (Lichess)', 'Lichess puzzles solved',
   'puzzle', 1, 10, 'AUTO', 'lichess_puzzles', true)
ON CONFLICT (name) DO UPDATE SET
  unit_label = EXCLUDED.unit_label,
  credit_per_unit = EXCLUDED.credit_per_unit,
  daily_cap_units = EXCLUDED.daily_cap_units,
  verification_mode = EXCLUDED.verification_mode,
  automation_key = EXCLUDED.automation_key,
  auto_approve = EXCLUDED.auto_approve;

-- 2. Chess time: 1 credit per minute, cap 60 minutes/day, auto-approved ----
UPDATE work_types
   SET unit_label = 'minute',
       credit_per_unit = 1,
       daily_cap_units = 60,
       auto_approve = true
 WHERE automation_key = 'lichess';

UPDATE work_types
   SET auto_approve = true
 WHERE automation_key = 'lichess_puzzles';

-- 3. Release Lichess submissions that were waiting for approval ------------
WITH pending AS (
  SELECT ws.id, ws.user_id, ws.credits_calculated
    FROM work_submissions ws
    JOIN work_types wt ON wt.id = ws.work_type_id
   WHERE ws.status = 'PENDING'
     AND ws.source = 'AUTO_SCRIPT'
     AND wt.auto_approve = true
     AND wt.automation_key IN ('lichess', 'lichess_puzzles')
     AND ws.credits_calculated > 0
),
updated AS (
  UPDATE work_submissions ws
     SET status = 'APPROVED',
         reviewed_at = now(),
         review_note = 'Auto-approved after enabling auto-approve for Lichess work types'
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
