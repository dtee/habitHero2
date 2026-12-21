-- Device ownership, login IP sightings, AdGuard-managed client names, and
-- scoped manual bypasses (device / user / legacy group).
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/004-device-sync.sql
BEGIN;

-- 1. User-level force blackout ------------------------------------------------
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS force_blackout BOOLEAN NOT NULL DEFAULT false;

-- 2. Devices: owner, AdGuard client name, device-level force blackout ---------
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS adguard_client_name TEXT;
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS force_blackout BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Existing single-child deployments: give legacy unowned devices to the one
-- non-admin user. Ambiguous multi-user deployments keep them unowned for an
-- admin to assign.
DO $$
DECLARE
    sole_user UUID;
    user_count INTEGER;
BEGIN
    SELECT count(*) INTO user_count FROM users WHERE role = 'user';
    IF user_count = 1 THEN
        SELECT id INTO sole_user FROM users WHERE role = 'user' LIMIT 1;
        UPDATE devices SET user_id = sole_user WHERE user_id IS NULL;
    END IF;
END $$;

-- Backfill deterministic, unique client names for existing devices.
UPDATE devices
SET adguard_client_name = 'hh-'
    || COALESCE(
        NULLIF(
            trim(both '-' from lower(regexp_replace(name, '[^A-Za-z0-9]+', '-', 'g'))),
            ''
        ),
        'device'
    )
    || '-' || left(id::text, 8)
WHERE adguard_client_name IS NULL;

ALTER TABLE devices ALTER COLUMN adguard_client_name SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'devices'::regclass AND conname = 'devices_adguard_client_name_key'
    ) THEN
        ALTER TABLE devices
            ADD CONSTRAINT devices_adguard_client_name_key UNIQUE (adguard_client_name);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

-- Replaced by adguard_client_name (deterministic `hh-<device-name>`).
ALTER TABLE devices DROP COLUMN IF EXISTS adguard_client_id;

-- 3. Login IP sightings --------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_sightings (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip_address    INET NOT NULL,
    ip_scope      TEXT NOT NULL CHECK (ip_scope IN ('internal','external')),
    is_loopback   BOOLEAN NOT NULL DEFAULT false,
    mac_address   TEXT,
    device_id     UUID REFERENCES devices(id) ON DELETE SET NULL,
    source        TEXT NOT NULL CHECK (source IN ('LOGIN','ADMIN')),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    seen_count    INTEGER NOT NULL DEFAULT 1,
    UNIQUE (user_id, ip_address)
);
CREATE INDEX IF NOT EXISTS idx_device_sightings_user_time
    ON device_sightings (user_id, last_seen_at DESC);

-- 4. Manual bypass scopes: legacy group, user (all devices), single device -----
ALTER TABLE manual_bypass ALTER COLUMN group_id DROP NOT NULL;
ALTER TABLE manual_bypass
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE manual_bypass
    ADD COLUMN IF NOT EXISTS device_id UUID REFERENCES devices(id) ON DELETE CASCADE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'manual_bypass'::regclass
          AND conname = 'manual_bypass_target_check'
    ) THEN
        ALTER TABLE manual_bypass
            ADD CONSTRAINT manual_bypass_target_check
            CHECK (
                (group_id IS NOT NULL)::int
                + (user_id IS NOT NULL)::int
                + (device_id IS NOT NULL)::int = 1
            );
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_manual_bypass_user
    ON manual_bypass (user_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_manual_bypass_device
    ON manual_bypass (device_id) WHERE status = 'ACTIVE';

COMMIT;
