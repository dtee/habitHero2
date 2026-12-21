-- Migrate Habit Hero from one link per (user, provider) to multiple linked
-- accounts per user/provider with per-account watermarks.
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/002-user-accounts.sql
BEGIN;

-- 1. Multi-account table (replaces user_links) -------------------------------
CREATE TABLE IF NOT EXISTS user_accounts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL,
    label            TEXT,
    identifier       TEXT NOT NULL,
    secret_encrypted TEXT,
    is_active        BOOLEAN NOT NULL DEFAULT true,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
    IF to_regclass('user_links') IS NOT NULL THEN
        INSERT INTO user_accounts (id, user_id, provider, label, identifier, is_active, created_at, updated_at)
        SELECT id, user_id, provider, label, url, true, created_at, updated_at
        FROM user_links
        ON CONFLICT (id) DO NOTHING;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_accounts_provider_identifier
    ON user_accounts (user_id, provider, lower(identifier));
CREATE INDEX IF NOT EXISTS idx_user_accounts_user ON user_accounts (user_id, provider);

-- 2. Attach auto submissions and runs to the account/user -------------------
ALTER TABLE work_submissions
    ADD COLUMN IF NOT EXISTS user_account_id UUID REFERENCES user_accounts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_submissions_account ON work_submissions (user_account_id);

ALTER TABLE automation_runs
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;

-- 3. Watermarks become per (work_type, account) -----------------------------
-- Preserve existing counters for every account matching the provider that
-- owned the old global watermark. Old Khan counters with no linked account
-- are dropped instead of being attached to the wrong person.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'provider_watermarks' AND column_name = 'user_account_id'
    ) THEN
        CREATE TABLE provider_watermarks_new (
            work_type_id    UUID NOT NULL REFERENCES work_types(id) ON DELETE CASCADE,
            user_account_id UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
            last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
            last_counter    BIGINT NOT NULL DEFAULT 0,
            synced_day      DATE NOT NULL,
            updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (work_type_id, user_account_id)
        );

        INSERT INTO provider_watermarks_new
            (work_type_id, user_account_id, last_synced_at, last_counter, synced_day, updated_at)
        SELECT pw.work_type_id, ua.id, pw.last_synced_at, pw.last_counter, pw.synced_day, pw.updated_at
        FROM provider_watermarks pw
        JOIN work_types wt ON wt.id = pw.work_type_id
        JOIN user_accounts ua ON ua.provider = CASE
            WHEN wt.automation_key = 'keybr' THEN 'keybr'
            WHEN wt.automation_key LIKE 'khan\_%' ESCAPE '\' THEN 'khan_academy'
            WHEN wt.automation_key = 'lichess' THEN 'lichess'
            ELSE wt.automation_key
        END
        ON CONFLICT (work_type_id, user_account_id) DO NOTHING;

        DROP TABLE provider_watermarks;
        ALTER TABLE provider_watermarks_new RENAME TO provider_watermarks;
    END IF;
END $$;

-- 4. Lichess automation reuses the existing chess work type -----------------
UPDATE work_types
SET verification_mode = 'HYBRID', automation_key = 'lichess'
WHERE name = 'Chess (Lichess / Chess.com)' AND automation_key IS NULL;

-- 5. Remove the old single-link table after it has been copied --------------
DROP TABLE IF EXISTS user_links;

COMMIT;
