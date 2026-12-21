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
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ
);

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
    name              TEXT NOT NULL,
    mac_address       TEXT UNIQUE,                     -- authoritative identity when set
    ip_address        INET,
    adguard_client_id TEXT,
    is_active         BOOLEAN NOT NULL DEFAULT true,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_devices_group ON devices(group_id);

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
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Work Submissions ---------------------------------------------
CREATE TABLE work_submissions (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id),
    work_type_id       UUID NOT NULL REFERENCES work_types(id),
    units_claimed      NUMERIC(8,2) NOT NULL CHECK (units_claimed > 0),
    credits_calculated INTEGER NOT NULL CHECK (credits_calculated >= 0),
    source             TEXT NOT NULL CHECK (source IN ('MANUAL','AUTO_SCRIPT')),
    status             TEXT NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING','APPROVED','REJECTED')),
    evidence_json      JSONB,                          -- auto: session ids + counters; manual: notes
    notes              TEXT,
    submitted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_by        UUID REFERENCES users(id),
    reviewed_at        TIMESTAMPTZ,
    review_note        TEXT                            -- rejection reason / credit-override note
);
CREATE INDEX idx_submissions_user_time ON work_submissions (user_id, submitted_at DESC);
CREATE INDEX idx_submissions_pending   ON work_submissions (status) WHERE status = 'PENDING';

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
    group_id     UUID NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
    requested_by UUID NOT NULL REFERENCES users(id),
    reason       TEXT NOT NULL,
    starts_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    ends_at      TIMESTAMPTZ NOT NULL,
    status       TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','CANCELLED')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (ends_at > starts_at)
);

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
-- One row per automated work type.
--   Khan: delta = sessions with eventTimestamp > last_synced_at
--   Keybr: delta = today's cumulative seconds - last_counter,
--          reset when synced_day != today (midnight guard)
CREATE TABLE provider_watermarks (
    work_type_id   UUID PRIMARY KEY REFERENCES work_types(id) ON DELETE CASCADE,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_counter   BIGINT NOT NULL DEFAULT 0,
    synced_day     DATE NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. Automation Runs ------------------------------------------------
CREATE TABLE automation_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trigger         TEXT NOT NULL CHECK (trigger IN ('KID_BUTTON','SCHEDULE')),
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED')),
    summary_json    JSONB,               -- per provider: {keybr:{...}, khan:{courses:[...]}}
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

-- 14. User Links (external accounts associated with a user) --------
-- Per-user links used by automated checkers and for quick reference,
-- e.g. provider='keybr', url='https://www.keybr.com/profile/...'.
CREATE TABLE user_links (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider   TEXT NOT NULL,              -- short slug, e.g. 'keybr', 'khan_academy'
    label      TEXT,
    url        TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, provider)
);
CREATE INDEX idx_user_links_user ON user_links (user_id);
