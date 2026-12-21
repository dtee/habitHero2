-- Migrate existing Habit Hero databases from password auth to Pocket ID OIDC.
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/001-oidc-auth.sql
BEGIN;

-- Drop the old role check before rewriting roles.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;

ALTER TABLE users ADD COLUMN IF NOT EXISTS external_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ALTER COLUMN username DROP NOT NULL;

-- Preserve legacy rows (and their ledger/foreign-key history) with a
-- non-OIDC identifier; real users are created/updated by Pocket ID sub claim.
UPDATE users
SET external_id = 'legacy:' || COALESCE(username, id::text)
WHERE external_id IS NULL;

ALTER TABLE users ALTER COLUMN external_id SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'users'::regclass AND conname = 'users_external_id_key'
    ) THEN
        ALTER TABLE users ADD CONSTRAINT users_external_id_key UNIQUE (external_id);
    END IF;
END $$;

UPDATE users
SET role = CASE
    WHEN upper(role) = 'ADMIN' THEN 'admin'
    WHEN upper(role) = 'KID' THEN 'user'
    WHEN role IN ('admin', 'user') THEN role
    ELSE 'user'
END;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','user'));
ALTER TABLE users DROP COLUMN IF EXISTS password_hash;

-- Old password-auth sessions must not survive the auth migration.
DELETE FROM sessions;

COMMIT;
