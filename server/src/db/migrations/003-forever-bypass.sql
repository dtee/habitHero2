-- Allow an emergency bypass to be indefinite ("Forever"): ends_at NULL means
-- the bypass stays ACTIVE until an admin ends it (or force blackout overrides).
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/003-forever-bypass.sql
BEGIN;

ALTER TABLE manual_bypass ALTER COLUMN ends_at DROP NOT NULL;

DO $$
DECLARE
    con record;
BEGIN
    FOR con IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'manual_bypass'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%ends_at%'
    LOOP
        EXECUTE format('ALTER TABLE manual_bypass DROP CONSTRAINT %I', con.conname);
    END LOOP;
END $$;

ALTER TABLE manual_bypass
    ADD CONSTRAINT manual_bypass_ends_at_check
    CHECK (ends_at IS NULL OR ends_at > starts_at);

COMMIT;
