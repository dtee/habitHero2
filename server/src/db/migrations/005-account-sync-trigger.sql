-- Allow per-account Sync runs (manual Sync and scheduled account sync) in
-- automation_runs.trigger.
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/005-account-sync-trigger.sql
BEGIN;

DO $$
DECLARE
    constraint_name TEXT;
BEGIN
    SELECT c.conname INTO constraint_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'automation_runs'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%trigger%';

    IF constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE automation_runs DROP CONSTRAINT %I', constraint_name);
    END IF;

    ALTER TABLE automation_runs
        ADD CONSTRAINT automation_runs_trigger_check
        CHECK (trigger IN ('KID_BUTTON','SCHEDULE','ACCOUNT_SYNC'));
END $$;

COMMIT;
