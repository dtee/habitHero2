-- Last-synced per-device AdGuard state (read from live AdGuard Filter rules).
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/005-device-adguard-state.sql
BEGIN;

ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS adguard_state TEXT
    CHECK (adguard_state IN ('blocked','unlocked'));
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS adguard_state_synced_at TIMESTAMPTZ;

COMMIT;
