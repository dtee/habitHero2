Habit Hero — Product & Technical Specification (v1.0)

Habit Hero is a self-hosted, credit-based parental control and reward platform backed by PostgreSQL, integrated with AdGuard Home (10.22.33.2) and OPNsense (10.22.33.1). It translates Raiden’s daily productive habits (Khan Academy, Keybr, chess, math) into credits that can be redeemed for time-boxed internet access, while keeping a configurable whitelist of educational sites accessible during blackouts.

1. Architecture & Network Enforcement Model

Rather than replacing OPNsense or AdGuard Home, Habit Hero acts as the orchestration layer and state machine above them.

Layer	Responsibility
Habit Hero Web App & API	Authentication, credit ledger, task catalog, approval workflow, automated scraper/checker runner, and redemption scheduler.
PostgreSQL	Single source of truth for users, devices, credit mappings, ledger transactions, active passes/windows, whitelist domains, and audit logs.
AdGuard Home (10.22.33.2)	DNS-level policy enforcement — manages client/device groups, blocks general internet domains during blackouts, and applies the allowed whitelist (Khan Academy, Lichess, Chess.com, Keybr).
OPNsense (10.22.33.1)	L3/L4 enforcement & NAT — redirects client DNS (port 53) to AdGuard Home, blocks DoT/QUIC bypasses (TCP 853, UDP 443), and manages scoped firewall aliases (e.g., hard kill-switches or temporary manual bypasses).

Fail-Safe & State Separation

⚬ Separate State Machines: Keep scheduled/earned internet access (Habit Hero passes) separate from emergency/manual admin bypasses and AdGuard health-check failover so an automated expiration never accidentally wipes out an admin override.
⚬ Outage Protection: Run a lightweight health-check watcher outside AdGuard (e.g., on Proxmox) to handle NAT failover if AdGuard goes down, preventing household-wide internet outages.

2. Database Schema (PostgreSQL)

A clean relational schema using an immutable credit ledger so balances can always be audited and never drift.

-- 1. Users & Auth
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id TEXT UNIQUE NOT NULL,       -- Pocket ID immutable sub claim
    username TEXT UNIQUE,
    email TEXT,                             -- synced from OIDC each login
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    created_at TIMESTAMPTZ DEFAULT now(),
    last_login_at TIMESTAMPTZ
);

-- 2. Managed Device Groups (synced with AdGuard Home / OPNsense)
CREATE TABLE device_groups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,                     -- e.g., "Raiden Primary Devices"
    adguard_tag TEXT,                       -- e.g., "device_raiden"
    opnsense_alias TEXT,                    -- optional scoped firewall alias
    is_blocked BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id UUID REFERENCES device_groups(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,   -- owner
    name TEXT NOT NULL,                     -- e.g., "Raiden iPad"
    mac_address TEXT,                       -- resolved from OPNsense ARP for internal IPs
    ip_address INET,                        -- current internal LAN IP
    adguard_client_name TEXT NOT NULL UNIQUE, -- e.g., "hh-raiden-ipad"
    force_blackout BOOLEAN NOT NULL DEFAULT false,
    is_active BOOLEAN NOT NULL DEFAULT true,
    last_seen_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-user login IP sightings (internal LAN + external; see device-management.md)
CREATE TABLE device_sightings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip_address INET NOT NULL,
    ip_scope TEXT NOT NULL CHECK (ip_scope IN ('internal','external')),
    is_loopback BOOLEAN NOT NULL DEFAULT false,
    mac_address TEXT,
    device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
    source TEXT NOT NULL CHECK (source IN ('LOGIN','ADMIN')),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    seen_count INTEGER NOT NULL DEFAULT 1,
    UNIQUE (user_id, ip_address)
);

-- 3. Whitelisted Domains (accessible during blackout)
CREATE TABLE whitelist_domains (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id UUID REFERENCES device_groups(id) ON DELETE CASCADE,
    domain TEXT NOT NULL,                   -- e.g., "khanacademy.org", "keybr.com"
    category TEXT DEFAULT 'Education',      -- Education, Chess, Utility
    is_enabled BOOLEAN NOT NULL DEFAULT true,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
);

-- 4. Work Definitions & Credit Mapping
CREATE TABLE work_types (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,                     -- e.g., "Khan Academy Math"
    description TEXT,
    unit_label TEXT NOT NULL,               -- e.g., "15 min", "1 lesson", "10 puzzles"
    credit_per_unit INTEGER NOT NULL,       -- e.g., 20 credits
    daily_cap_units INTEGER,                -- optional anti-farming cap
    verification_mode TEXT NOT NULL CHECK (verification_mode IN ('MANUAL', 'AUTO', 'HYBRID')),
    automation_key TEXT,                    -- e.g., "keybr", "khan_academy"
    is_active BOOLEAN NOT NULL DEFAULT true
);

-- 5. Work Submissions (Manual & Automated)
CREATE TABLE work_submissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id),
    work_type_id UUID REFERENCES work_types(id),
    units_claimed NUMERIC(6,2) NOT NULL,
    credits_calculated INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('MANUAL', 'AUTO_SCRIPT')),
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    evidence_json JSONB,                    -- e.g., {"keybr_minutes": 18, "wpm": 42}
    notes TEXT,
    submitted_at TIMESTAMPTZ DEFAULT now(),
    reviewed_by UUID REFERENCES users(id),
    reviewed_at TIMESTAMPTZ
);

-- 6. Immutable Credit Ledger
CREATE TABLE credit_ledger (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id),
    delta INTEGER NOT NULL,                 -- positive for earned, negative for spent
    reason TEXT NOT NULL,
    submission_id UUID REFERENCES work_submissions(id),
    redemption_id UUID,                     -- FK to access_redemptions
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ DEFAULT now()
);

-- 7. Redemption Catalog & Active Access Windows
CREATE TABLE access_packages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,                     -- e.g., "Morning Block", "Afternoon Block", "1 Hour Anytime"
    credit_cost INTEGER NOT NULL,
    duration_minutes INTEGER,               -- null if fixed time block
    window_start TIME,                      -- e.g., 15:00
    window_end TIME,                        -- e.g., 18:00
    is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE access_redemptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id),
    group_id UUID REFERENCES device_groups(id),
    package_id UUID REFERENCES access_packages(id),
    credits_spent INTEGER NOT NULL,
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('SCHEDULED', 'ACTIVE', 'EXPIRED', 'REVOKED')),
    created_at TIMESTAMPTZ DEFAULT now()
);

-- 8. Per-User External Accounts
-- External accounts belong to a specific user (not to the household). A user
-- may have multiple accounts per provider (several Keybr profiles, several
-- Khan Academy accounts, several Lichess usernames). Used by automated
-- checkers and for quick admin reference.
CREATE TABLE user_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,                 -- short slug, e.g. 'keybr', 'khan_academy', 'lichess'
    label TEXT,                             -- optional human label
    identifier TEXT NOT NULL,               -- profile URL, username, or other provider identifier
    secret_encrypted TEXT,                  -- AES-256-GCM secret (e.g. Khan session cookies)
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_user_accounts_provider_identifier
    ON user_accounts (user_id, provider, lower(identifier));
CREATE INDEX idx_user_accounts_user ON user_accounts (user_id, provider);


3. UI & UX Design Specification

A. User Flow — Raiden (Kid Portal)

Designed to feel motivating, clear, and game-like—no clutter or admin jargon.

1. Dashboard (/)
  ⚬ Credit Hero Card: Large current balance (Available Credits), Lifetime Credits Earned, and a simple progress bar toward his favorite redemption package (e.g., Afternoon Block).
  ⚬ Internet Status Banner: Shows either Blackout Mode (Study Sites Open) or Internet Unlocked — 42 min remaining with a live countdown.
  ⚬ Quick Actions: Check My Work (Auto), Submit Work Manually, Redeem Credits.
2. Earn Credits (/earn)
  ⚬ Best Value Leaderboard / Catalog: Sorted by credits earned per unit/time so Raiden can immediately see which work earns the most credit (with a subtle "Top Earner" badge).
  ⚬ Manual Submission Form: Select work type, enter units/minutes completed, add optional note (e.g., "Finished 2 lessons on fractions"), and submit for admin approval.
  ⚬ Auto-Verify Trigger: One-click button (Sync Khan Academy & Keybr) that kicks off the automated checker script, shows a live spinner/status (Checking Keybr... Checking Khan Academy...), and displays the newly created submission(s) and credits earned.
3. Redeem Store (/store)
  ⚬ Cards for time blocks (Morning Block, Afternoon Block, Evening Block) and flexible durations (30 min, 1 hour).
  ⚬ Shows exact credit cost, whether it fits his current balance, and the exact unlock/re-lock times before confirmation.
4. History (/history)
  ⚬ Simple timeline of earned credits (Approved / Pending / Rejected badges), automated verification proofs, and past redemptions.

B. Admin Flow (Parent Console)

Built for fast approvals and safe network control.

0. Console Navigation (shared by every /admin page)
  ⚬ Left sidebar on desktop listing all admin pages, current page highlighted, Log out at the bottom.
  ⚬ Phones: sidebar collapses to a Menu button; tapping it opens the page list as a dropdown that closes after a choice.
  ⚬ Breadcrumb above each page (Admin › current page); Admin links back to the Overview.
  ⚬ One click switches pages from anywhere — no browser back button required.

1. Overview & Approval Queue (/admin)
  ⚬ Pending Approvals: Table/cards of Raiden’s manual (and any flagged auto) submissions with one-click Approve, Edit Credit & Approve, or Reject (with optional reason).
  ⚬ Enforcement Status: a single at-a-glance answer to "are we in blackout mode right now?" — a headline (BLOCKED MODE / UNLOCKED), per-user sections with per-device rows showing each device's state (Blocked / Unlocked by pass / Unlocked by user or device bypass / Force blackout) and reason (device force-block, user force-block, group force-blackout, pass name + end time, bypass reason + end time), the last AdGuard push timestamp or its failure, and a Refresh button. Computed from the same per-device desired rules the sync pushes, and compared with the rules AdGuard currently holds, so a stale or failed push is visible. Exposed by GET /api/admin/network-status. Admins can block/unblock one device or all devices of a user.
  ⚬ Live Network Status: Current state of AdGuard Home sync, OPNsense API connectivity, and active unlock timers.
  ⚬ Quick Override: Buttons to Grant 15m Bonus, Force Blackout Now, or Manual Bypass (1 hr) with automatic expiration.
2. Device Groups & Enforcement (/admin/devices)
  ⚬ Habit Hero stores devices (owner, name, internal IP, MAC, group, `hh-<device-name>` AdGuard client name) and configures AdGuard clients itself.
  ⚬ Device IPs are learned from logins (internal LAN only; MAC looked up in OPNsense ARP on the first sighting for that user); external login IPs are recorded per user without OPNsense or AdGuard lookup. Admins can also add/edit a device and configure its internal IP.
  ⚬ Per device: Block / Unblock (force-block or timed/forever bypass). Per user: Block all devices / Unblock all devices.
  ⚬ Check devices compares Habit Hero with live AdGuard clients/rules and OPNsense ARP; Sync devices to AdGuard reconciles managed `hh-` clients and pushes rules. Does not touch manual AdGuard clients.
3. Blackout Whitelist Manager (/admin/whitelist)
  ⚬ Manage domains that stay accessible during blackout (pre-seeded with khanacademy.org, lichess.org, chess.com, keybr.com).
  ⚬ Group by category (Education, Chess, Typing), add/remove/toggle individual domains, and include a Sync to AdGuard Now button that pushes the exact rule set (@@||domain^$client=...) to AdGuard Home.
4. Work & Credit Rules (/admin/rules)
  ⚬ CRUD interface for work_types (name, unit label, credit value, daily cap, verification mode: Manual, Auto, or Hybrid).
  ⚬ CRUD interface for access_packages (Morning / Afternoon / Evening windows, durations, credit costs).
  ⚬ Direct Manual Credit Adjustment tool (bonus or deduction with mandatory reason written to credit_ledger).
5. Automation Logs (/admin/automation)
  ⚬ History of every automated script run (triggered by Raiden or scheduled), stdout/summary JSON, credits calculated, and any auth/cookie expiration alerts for Khan Academy or Keybr.
6. Users & Linked Accounts (/admin/users)
  ⚬ List every user (admin and user) with role, username/email, display name, and last login.
  ⚬ Attach, edit, or remove any number of external accounts per user: provider slug (e.g. keybr, khan_academy, lichess), optional label, identifier (profile URL or username), and for Khan Academy a write-only session-cookie secret.
  ⚬ Multiple accounts per provider are allowed. Each account is edited/removed by account id; duplicate (user, provider, identifier) pairs are rejected. Changes are written to audit_logs, without secret values.
  ⚬ The Keybr/Khan/Lichess accounts configured here are what the auto-checker reads for that user; the legacy household-wide keybr.profile_url setting and global Khan cookie file are no longer used.

4. Automated Verification Flow (multi-account loop: Keybr, Khan Academy, Lichess, ...)

1. Trigger: Raiden clicks Check My Work (Auto) in the UI -> POST /api/automation/run; the server runs every active linked account for the signed-in user.
2. Job Execution: Backend creates a run record and dispatches a lightweight worker script (Python/Playwright or API client depending on provider) inside a container.
3. Provider Checks & Deduplication:
  ⚬ Account Resolution: the runner loads every active `user_accounts` row for the run's user and dispatches each account to the adapter for its provider. Providers with configured work types but no linked account are reported as skipped; a user with no active accounts gets a clear failed-run message.
  ⚬ Keybr: each linked profile URL is scraped for today's cumulative practice time; delta is computed against that account's own watermark (1 credit/minute, user daily cap shared across accounts).
  ⚬ Khan Academy: each linked account has its own encrypted session cookies; the crawler opens `/profile/me/progress` in that account's isolated context and reads today's Exercise sessions per course, comparing against that account's own watermark.
  ⚬ Lichess: each linked username is read from the public Lichess games API; finished non-correspondence games today count toward the existing chess work type (1 credit per 5-minute block, user daily cap shared).
  ⚬ Failure isolation: an expired Khan session, invalid link, or provider error affects only that account; the other accounts are still checked.
  ⚬ Idempotency: per-account `provider_watermarks (work_type_id, user_account_id)` and submission evidence prevent clicking the button twice from double-awarding the same work.
4. Entry Creation:
  ⚬ Calculates credits using the active work_types mapping.
  ⚬ Inserts a work_submissions row with source = 'AUTO_SCRIPT'.
  ⚬ Depending on admin config per rule:
    ⚬ Auto-Approve: Immediately sets status = 'APPROVED' and writes to credit_ledger.
    ⚬ Review-First: Sets status = 'PENDING' so an admin can one-click approve.
5. Fallback: If a session/token expires or scraping fails, the UI surfaces a friendly message to Raiden ("Couldn't check automatically right now — you can submit manually!") and alerts the admin console.

5. Key Integration Contract (AdGuard Home & OPNsense)

⚬ AdGuard Home Sync (10.22.33.2):
  ⚬ Habit Hero manages one persistent AdGuard client per active, configured device, named `hh-<device-name>` (sanitized, unique) with `ids` = device MAC + internal LAN IP and `use_global_settings = true`. AdGuard v1.0.2 rejects duplicate client IP/MAC, so overlapping legacy clients are adopted in place; rules target the client by name.
  ⚬ Per-device rules use `$client=<client_name>`: allow rules `@@||domain^$client=<name>` for the device group's enabled whitelist domains, and a catch-all block rule `||*$client=<name>` when the device is effectively blocked. Legacy group `$ctag` block/allow rules are no longer generated.
  ⚬ Effective block: force-block at device, owner user, or group level wins; otherwise a device is unlocked by an active redemption for its owner or an active bypass targeting the device, owner user, or group. Redemptions unlock all of the user's active devices (except force-blocked ones).
  ⚬ Per-device and per-user force-blocks and bypasses: `devices.force_blackout`, `users.force_blackout`, and `manual_bypass` scoped to `device_id`, `user_id`, or legacy `group_id`.
  ⚬ Sync ordering: update/add desired `hh-` clients (adopting an overlapping legacy/manual client by renaming it in place, since AdGuard rejects duplicate IP/MAC), push and verify rules, then delete stale managed `hh-` clients. Unrelated manual AdGuard clients are untouched. Adopting a legacy client with a MAC backfills a missing device MAC.
⚬ Scheduler Loop: A background worker ticks every 30–60 seconds:
  ⚬ Activates SCHEDULED redemptions whose starts_at <= now().
  ⚬ Expires ACTIVE redemptions whose ends_at <= now() and re-applies the AdGuard block rule.
  ⚬ Recomputes desired rules and pushes to AdGuard only when they changed since the last successful push in this process (or the previous push failed); a manual Sync to AdGuard Now forces a push and verifies the read-back.
⚬ OPNsense (10.22.33.1):
  ⚬ Queries `GET /api/diagnostics/interface/getArp` (basic auth; API key needs Diagnostics: ARP Table) to resolve a device MAC for a first-time internal LAN login and to backfill missing MACs on sync. Expired ARP entries are ignored; a conflicting MAC is reported, never overwritten.
  ⚬ **Sync MAC from OPNsense** (`POST /api/admin/devices/sync-mac`) reads ARP and ISC DHCPv4 leases (`GET /api/dhcpv4/leases/searchLease`), prefers static leases, and updates existing devices: MAC→IP when a device has a MAC, otherwise IP→MAC. Conflicts with another HH device are reported, not overwritten.
  ⚬ **Sync State from AdGuard** (`POST /api/admin/devices/sync-state`) reads live AdGuard user rules and stores each device's Unlocked/Blocked state from its `||*$client=<client-name>` catch-all block rule, with a sync timestamp.
  ⚬ Maintains DNS NAT redirect (port 53 -> AdGuard), blocks DoT (853) and QUIC (UDP 443) for managed groups, and exposes firewall alias toggles for hard L3/L4 cutoffs or admin bypasses.
⚬ Status Check (read-only, used by /admin):
  ⚬ GET /api/admin/network-status returns: per-user and per-device enforcement state (actual blocked/unlocked from live AdGuard `$client` rules when reachable, plus desired state and reason), the overall actual blocked flag, whether the rules AdGuard actually holds match what Habit Hero last wanted (in sync / drifted), the last push timestamp and any push error, and AdGuard/OPNsense reachability.
  ⚬ It never mutates state. Drift detection compares the live AdGuard user rules against the desired set built from the DB, so a failed or partial push shows up as "drifted" instead of being silently trusted.
⚬ Device Check (read-only, used by /admin/devices):
  ⚬ GET /api/admin/devices/check compares managed `hh-` clients, live rules, and OPNsense ARP per device and reports orphan clients/conflicts. POST /api/admin/devices/sync fills missing MACs, reconciles clients/rules, and removes stale `hh-` clients.

6. Recommended Tech Stack & MVP Milestones

⚬ Backend / Worker: FastAPI (Python) or Node/Express + PostgreSQL + background cron/APScheduler. (Python is convenient if your Keybr/Khan Academy automation uses Playwright.)
⚬ Frontend: React / Next.js or simple server-rendered UI with Tailwind CSS (mobile-friendly so Raiden can check credits on a tablet and you can approve from a phone).
⚬ Phase 1 (Core MVP): PostgreSQL schema, Auth (Admin/Kid), manual work submission + approval queue, credit ledger, and AdGuard Home whitelist/block sync.
⚬ Phase 2 (Redemption Windows): Morning/Afternoon/Evening blocks, countdown timer, scheduler loop, and manual admin bypass separation.
⚬ Phase 3 (Automation): One-click Keybr & Khan Academy checker scripts, idempotency tracking, and run logs in Admin Console.
