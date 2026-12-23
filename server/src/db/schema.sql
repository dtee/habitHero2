-- ============================================================
-- HABIT HERO SCHEMA v1 (fresh; PostgreSQL 18)
-- Apply with: psql "$DATABASE_URL" -f schema.sql
-- Source of truth: specs/spec.md + specs/credit-economy.md + specs/ui-flows.md
-- ============================================================

-- 1. Users & Auth -------------------------------------------------
CREATE TABLE users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id   TEXT UNIQUE NOT NULL,                 -- Pocket ID immutable sub claim
    username      TEXT UNIQUE,                          -- optional display handle
    email         TEXT,                                 -- synced from OIDC on every login
    display_name  TEXT NOT NULL,                        -- synced from OIDC name claim
    role          TEXT NOT NULL CHECK (role IN ('admin','user')),
    force_blackout BOOLEAN NOT NULL DEFAULT false,      -- block all of this user's devices
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ
);

-- 1b. Per-User External Accounts -----------------------------------
-- A user may link any number of accounts per provider (multiple Keybr
-- profiles, multiple Khan Academy accounts, etc.). Automated checkers
-- iterate over these rows and keep watermarks per account.
CREATE TABLE user_accounts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL,                    -- keybr, khan_academy, lichess, ...
    label            TEXT,                             -- optional human label
    identifier       TEXT NOT NULL,                    -- profile URL, username, etc.
    secret_encrypted TEXT,                             -- AES-256-GCM (e.g. Khan session cookies)
    is_active        BOOLEAN NOT NULL DEFAULT true,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_user_accounts_provider_identifier
    ON user_accounts (user_id, provider, lower(identifier));
CREATE INDEX idx_user_accounts_user ON user_accounts (user_id, provider);

-- 2. Device Groups & Devices --------------------------------------
CREATE TABLE device_groups (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name           TEXT NOT NULL UNIQUE,
    adguard_ctag   TEXT NOT NULL,                      -- AdGuard client tag, e.g. 'user_child'
    opnsense_alias TEXT,                               -- optional L3/L4 alias (post-MVP)
    force_blackout BOOLEAN NOT NULL DEFAULT false,     -- admin kill-switch: overrides passes AND bypasses
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE devices (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id          UUID NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
    user_id           UUID REFERENCES users(id) ON DELETE SET NULL,  -- owner (nullable = unassigned)
    name              TEXT NOT NULL,
    mac_address       TEXT UNIQUE,                     -- authoritative identity when set
    ip_address        INET,
    adguard_client_name TEXT NOT NULL UNIQUE,          -- `hh-<device-name>`, managed in AdGuard
    adguard_state     TEXT CHECK (adguard_state IN ('blocked','unlocked')),
    adguard_state_synced_at TIMESTAMPTZ,               -- last Sync State from AdGuard
    force_blackout    BOOLEAN NOT NULL DEFAULT false,  -- per-device block override
    is_active         BOOLEAN NOT NULL DEFAULT true,
    last_seen_at      TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_devices_group ON devices(group_id);
CREATE INDEX idx_devices_user ON devices(user_id);

-- 2b. Login IP sightings ---------------------------------------------------
-- One row per (user, IP). Internal LAN sightings can create/update devices;
-- external and loopback sightings are recorded but never sent to OPNsense
-- or AdGuard.
CREATE TABLE device_sightings (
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
CREATE INDEX idx_device_sightings_user_time
    ON device_sightings (user_id, last_seen_at DESC);

-- 3. Whitelist (accessible during blackout) -----------------------
CREATE TABLE whitelist_domains (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id   UUID NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
    domain     TEXT NOT NULL,
    category   TEXT NOT NULL DEFAULT 'Education'
               CHECK (category IN ('Education','Chess','Utility')),
    is_enabled BOOLEAN NOT NULL DEFAULT true,
    notes      TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, domain)
);

-- 3b. Work Categories (admin-managed groups for work types) ---------------
CREATE TABLE work_categories (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 40),
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Work Types (credit mapping) ----------------------------------
-- Deviations from spec.md §2 (see plan):
--   * course_key folded into automation_key (unique; identifies provider/course)
--   * auto_approve added (ui-flows.md §3)
CREATE TABLE work_types (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name              TEXT NOT NULL UNIQUE,
    description       TEXT,
    unit_label        TEXT NOT NULL,                   -- 'exercise','minute','problem','task'
    credit_per_unit   INTEGER NOT NULL CHECK (credit_per_unit > 0),
    daily_cap_units   NUMERIC(8,2),                    -- NULL = uncapped
    verification_mode TEXT NOT NULL CHECK (verification_mode IN ('MANUAL','AUTO','HYBRID')),
    automation_key    TEXT UNIQUE,                     -- NULL = manual; else 'khan_fractions','keybr',...
    auto_approve      BOOLEAN NOT NULL DEFAULT false,
    is_active         BOOLEAN NOT NULL DEFAULT true,
    bonus_window_start TIME,                           -- NULL = no bonus window configured
    bonus_window_end   TIME,                           -- NULL = no bonus window configured
    bonus_multiplier   NUMERIC(4,2) NOT NULL DEFAULT 1 CHECK (bonus_multiplier >= 1), -- early-bird bonus (household-tz wall clock)
    cap_mode           TEXT NOT NULL DEFAULT 'hard_cap'
                       CHECK (cap_mode IN ('hard_cap','uncapped','soft_review')),
    CHECK (cap_mode = 'uncapped' OR daily_cap_units IS NOT NULL),
    category_id        UUID REFERENCES work_categories(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Work Submissions ---------------------------------------------
CREATE TABLE work_submissions (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id),
    user_account_id    UUID REFERENCES user_accounts(id) ON DELETE SET NULL,
    work_type_id       UUID NOT NULL REFERENCES work_types(id),
    units_claimed      NUMERIC(8,2) NOT NULL CHECK (units_claimed > 0),
    credits_calculated INTEGER NOT NULL CHECK (credits_calculated >= 0),
    source             TEXT NOT NULL CHECK (source IN ('MANUAL','AUTO_SCRIPT')),
    status             TEXT NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
    credits_awarded   INTEGER CHECK (credits_awarded IS NULL OR credits_awarded >= 0),
    work_date         DATE,                                  -- household-tz day; NULL = submitted_at day
    review_flag       BOOLEAN NOT NULL DEFAULT false,        -- soft_review threshold crossed
    cancellation_note TEXT,
    cancelled_by      UUID REFERENCES users(id),
    idempotency_key   TEXT,                                  -- manual submit dedupe
    evidence_json      JSONB,                          -- auto: session ids + counters; manual: notes
    notes              TEXT,
    submitted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_by        UUID REFERENCES users(id),
    reviewed_at        TIMESTAMPTZ,
    review_note        TEXT                            -- rejection reason / credit-override note
);
CREATE INDEX idx_submissions_user_time ON work_submissions (user_id, submitted_at DESC);
CREATE INDEX idx_submissions_pending   ON work_submissions (status) WHERE status = 'PENDING';
CREATE INDEX idx_submissions_account   ON work_submissions (user_account_id);
CREATE UNIQUE INDEX uq_work_submissions_user_idempotency
    ON work_submissions (user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 6. Access Packages & Redemptions ---------------------------------
CREATE TABLE access_packages (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name             TEXT NOT NULL UNIQUE,
    credit_cost      INTEGER NOT NULL CHECK (credit_cost > 0),
    duration_minutes INTEGER CHECK (duration_minutes > 0),   -- flexible chunks
    window_start     TIME,                                       -- fixed blocks
    window_end       TIME,
    is_active        BOOLEAN NOT NULL DEFAULT true,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Fixed block (window set) has NULL duration; flexible chunk has duration, NULL window
    CHECK ((duration_minutes IS NOT NULL) = (window_start IS NULL))
);

CREATE TABLE access_redemptions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id),
    group_id      UUID NOT NULL REFERENCES device_groups(id),
    package_id    UUID NOT NULL REFERENCES access_packages(id),
    credits_spent INTEGER NOT NULL CHECK (credits_spent > 0),
    starts_at     TIMESTAMPTZ NOT NULL,
    ends_at       TIMESTAMPTZ NOT NULL,
    status        TEXT NOT NULL DEFAULT 'SCHEDULED'
                  CHECK (status IN ('SCHEDULED','ACTIVE','EXPIRED','REVOKED')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (ends_at > starts_at)
);
CREATE INDEX idx_redemptions_user ON access_redemptions (user_id, status);

-- 7. Manual Bypass (emergency unblock) -----------------------------
-- Separate state machine (spec.md §1 fail-safe): never touches credits
-- or the ledger; expires independently of redemptions.
CREATE TABLE manual_bypass (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id     UUID REFERENCES device_groups(id) ON DELETE CASCADE,  -- legacy group scope
    user_id      UUID REFERENCES users(id) ON DELETE CASCADE,          -- all devices of a user
    device_id    UUID REFERENCES devices(id) ON DELETE CASCADE,        -- one device
    requested_by UUID NOT NULL REFERENCES users(id),
    reason       TEXT NOT NULL,
    starts_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    ends_at      TIMESTAMPTZ,                          -- NULL = Forever (until manually ended)
    status       TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','CANCELLED')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (ends_at IS NULL OR ends_at > starts_at),
    CHECK ((group_id IS NOT NULL)::int + (user_id IS NOT NULL)::int + (device_id IS NOT NULL)::int = 1)
);
CREATE INDEX idx_manual_bypass_user ON manual_bypass(user_id) WHERE status = 'ACTIVE';
CREATE INDEX idx_manual_bypass_device ON manual_bypass(device_id) WHERE status = 'ACTIVE';

-- 7b. Force-block intervals -----------------------------------------
-- One row per target force-block turn-on; ended_at closes it. Used by the
-- Calendar Month "parent-blocked" marker (spec.md §8.3).
CREATE TABLE force_block_intervals (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope       TEXT NOT NULL CHECK (scope IN ('USER','DEVICE','GROUP','ALL')),
    target_id   UUID,
    started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at    TIMESTAMPTZ,
    created_by  UUID REFERENCES users(id),
    CHECK (ended_at IS NULL OR ended_at > started_at)
);
CREATE INDEX idx_force_block_intervals_user_time ON force_block_intervals (user_id, started_at, ended_at);

-- 8. Immutable Credit Ledger ---------------------------------------
-- Append-only: all credit changes go through CreditService, which
-- INSERTs rows here and never UPDATEs. Balance is derived.
CREATE TABLE credit_ledger (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id),
    delta         INTEGER NOT NULL CHECK (delta <> 0),
    reason        TEXT NOT NULL,
    submission_id UUID REFERENCES work_submissions(id),
    redemption_id UUID REFERENCES access_redemptions(id),   -- real FK
    created_by    UUID REFERENCES users(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_ledger_user ON credit_ledger (user_id, created_at DESC);

-- Derived balances (no stored balance column; ledger is truth)
CREATE VIEW user_balances AS
SELECT u.id AS user_id,
       COALESCE(SUM(l.delta), 0)                             AS balance,
       COALESCE(SUM(l.delta) FILTER (WHERE l.delta > 0), 0)  AS lifetime_earned,
       COALESCE(SUM(-l.delta) FILTER (WHERE l.delta < 0), 0) AS lifetime_spent
FROM users u
LEFT JOIN credit_ledger l ON l.user_id = u.id
GROUP BY u.id;

-- 9. Provider Watermarks (auto-check dedupe) ------------------------
-- One row per (automated work type, linked account). Sharing a counter
-- across accounts or users would let one account's work mask another's.
--   Khan: delta = sessions with eventTimestamp > last_synced_at
--   Keybr: delta = today's cumulative seconds - last_counter,
--          reset when synced_day != today (midnight guard)
--   Lichess: delta = today's game seconds - last_counter (leftover kept)
CREATE TABLE provider_watermarks (
    work_type_id   UUID NOT NULL REFERENCES work_types(id) ON DELETE CASCADE,
    user_account_id UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_counter   BIGINT NOT NULL DEFAULT 0,
    synced_day     DATE NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (work_type_id, user_account_id)
);

-- 9b. Work Ingestions (durable automated-ingest identity) ------------------
-- One row per ingested provider item / watermark delta. A unique key makes a
-- repeated or concurrent automated sync a no-op; the watermark advances only
-- after the submission + ledger commit succeed (spec.md §7.4).
CREATE TABLE work_ingestions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_account_id  UUID REFERENCES user_accounts(id) ON DELETE SET NULL,
    work_type_id     UUID NOT NULL REFERENCES work_types(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL,
    identity_key     TEXT NOT NULL,
    submission_id    UUID REFERENCES work_submissions(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_account_id, work_type_id, provider, identity_key)
);
CREATE INDEX idx_work_ingestions_lookup ON work_ingestions (user_id, work_type_id, provider);

-- 10. Automation Runs ------------------------------------------------
CREATE TABLE automation_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID REFERENCES users(id) ON DELETE SET NULL,
    trigger         TEXT NOT NULL CHECK (trigger IN ('KID_BUTTON','SCHEDULE','ACCOUNT_SYNC')), -- see migration 005
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED')),
    summary_json    JSONB,               -- { accounts: [{provider, accountId, status, credits, ...}] }
    credits_awarded INTEGER NOT NULL DEFAULT 0,
    error           TEXT
);
CREATE INDEX idx_runs_time ON automation_runs (started_at DESC);

-- 11. Settings (integration config; replaces old repo's plaintext
--     accounts.json / .env credentials) --------------------------------
-- is_secret rows are stored AES-256-GCM encrypted (APP_SECRET env).
CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    is_secret  BOOLEAN NOT NULL DEFAULT false,
    updated_by UUID REFERENCES users(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 12. Sessions (express-session PG store) ----------------------------
CREATE TABLE sessions (
    sid    VARCHAR PRIMARY KEY,
    sess   JSONB NOT NULL,
    expire TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_sessions_expire ON sessions (expire);

-- 13. Audit Logs (admin actions trail; spec.md §2 prose) --------------
CREATE TABLE audit_logs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id    UUID REFERENCES users(id),
    action      TEXT NOT NULL,          -- 'BYPASS_CREATED','SETTINGS_UPDATED','CREDIT_OVERRIDDEN',...
    target      TEXT,
    detail_json JSONB,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
