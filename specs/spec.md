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
  ⚬ Earn Today strip: one row per work type. It shows remaining credits where a limit applies, "No daily limit" for `uncapped` types, and the parent-review threshold for `soft_review` types (§7.2).
  ⚬ Recent work: the latest unified work line items, manual and automated together (§7.1).
  ⚬ Quick Actions: Check My Work (Auto), **Log work**, Redeem Credits.
2. Credits → Earn
  ⚬ Best Value Leaderboard / Catalog: Sorted by credits earned per unit/time so Raiden can immediately see which work earns the most credit (with a subtle "Top Earner" badge).
  ⚬ **Log work**: the shared mobile-first sheet for manual work (§7.3).
  ⚬ **Check my work**: the one-click automated sync with loading, no-activity, credited, zero-credit and failure states, plus a per-source Last synced timestamp (§7.4).
  ⚬ **Today's work**: all of today's manual and automated work line items in the unified shape, newest first.
3. Redeem Store (/store)
  ⚬ Cards for time blocks (Morning Block, Afternoon Block, Evening Block) and flexible durations (30 min, 1 hour).
  ⚬ Shows exact credit cost, whether it fits his current balance, and the exact unlock/re-lock times before confirmation.
4. Calendar and activity (`/calendar`)
  ⚬ A single shared Calendar route for both roles, with Day, 3–4 Days, Week and Month views. It shows unified work line items for the selected day and a full activity list (§8).
  ⚬ Rejected and Adjusted items stay visible with their parent note. Parents can view All users or one user; users see only their own activity.

B. Admin Flow (Parent Console)

Built for fast approvals and safe network control.

0. Console Navigation (shared by every /admin page)
  ⚬ Left sidebar on desktop listing all admin pages, current page highlighted, Log out at the bottom.
  ⚬ Phones: sidebar collapses to a Menu button; tapping it opens the page list as a dropdown that closes after a choice.
  ⚬ Breadcrumb above each page (Admin › current page); Admin links back to the Overview.
  ⚬ One click switches pages from anywhere — no browser back button required.

1. Overview & Approval Queue (/admin)
  ⚬ Pending Approvals: cards using the unified work line-item shape for manual items and review-first or flagged automated items. Actions are Approve, Adjust credits & approve (parent note required), and Reject (parent note required). The same responsive sheets are used on phones (§7.5).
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
  ⚬ CRUD interface for work_types (name, unit label, credit value, cap mode `hard_cap` / `uncapped` / `soft_review` and its threshold, verification mode: Manual, Auto, or Hybrid). See §7.2.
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
  ⚬ Idempotency: a durable provider-item identity (or the per-account/per-work-type watermark delta for aggregate sources) is stored with the submission and ledger write, so repeated and concurrent checks never re-award already-ingested work. See §7.4 for the full rule.
4. Entry Creation:
  ⚬ Calculates credits using the active work_types mapping and the household-timezone day (§7.2).
  ⚬ Checks the cap mode: a `soft_review` item over its threshold is routed to Pending review even if the work type normally auto-approves. A hard-capped item above the remaining limit is not silently clamped; it is recorded with 0 awarded credits and surfaced as a zero-credit result (§7.4).
  ⚬ Inserts a work_submissions row with source = 'AUTO_SCRIPT'. Rejected or previously ingested provider items are never recreated.
  ⚬ Depending on admin config per rule:
    ⚬ Auto-Approve: Immediately sets status = 'APPROVED' and writes to credit_ledger.
    ⚬ Review-First: Sets status = 'PENDING' so an admin can one-click approve.
5. Fallback: If a session/token expires or scraping fails, the UI surfaces a friendly message to Raiden ("Couldn't check automatically right now — you can submit manually!") and alerts the admin console.

5. Key Integration Contract (AdGuard Home & OPNsense)

⚬ AdGuard Home Sync (10.22.33.2):
  ⚬ Habit Hero manages one persistent AdGuard client per active, configured device, named `hh-<device-name>` (sanitized, unique) with `ids` = device MAC + internal LAN IP and `use_global_settings = true`. AdGuard v1.0.2 rejects duplicate client IP/MAC, so overlapping legacy clients are adopted in place; rules target the client by name.
  ⚬ Per-device rules use `$client=<client_name>`: allow rules `@@||domain^$client=<name>` for the device group's enabled whitelist domains, and a catch-all block rule `||*$client=<name>` when the device is effectively blocked. Legacy group `$ctag` block/allow rules are no longer generated.
  ⚬ Effective block: an active redemption for the device's owner (`status = 'ACTIVE'` and `ends_at > now()`) unlocks all of the user's active devices even when a device, user, or group force-block is set; the force-block flags stay set and apply again when the pass ends. Otherwise force-block at device, owner user, or group level wins over manual bypasses; without a force-block a device is unlocked by an active bypass targeting the device, owner user, or group.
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

7. Work Submission & Unified Work Line-Item Spec (mobile-first)

This section is the authoritative contract for logging, crediting, reviewing and displaying work. It covers manual submissions and automated provider activity. It does not change role permissions, credit rates, or the shared AppShell/breadcrumb architecture. Where the current schema or API cannot yet supply a required value, the gap is recorded in §9 rather than assumed to exist.

7.1 Unified Work Line-Item Model

One normalized line item is used by Home, Credits → Earn, the Calendar Day view and the Calendar activity list. Manual work and automated work use the same shape; automated items are never visible only in Automation Logs.

Required fields:
- **Work type**: id, current display name and unit label.
- **Source**: `sourceKind` (`manual` or `auto`) and a human badge: `Manual`, or the provider label (`Khan Academy`, `Keybr`, `Chess`, etc.). A manually logged HYBRID item still carries the `Manual` badge.
- **Quantity and unit**: the claimed units and the unit label (minutes, exercises, problems, tasks, sessions, and so on).
- **Credits**: `creditsCalculated` and `creditsAwarded` as separate values. `creditsCalculated` is the snapshot at submission; `creditsAwarded` is the amount actually written to the ledger. Pending and Rejected items have no awarded amount; display them as 0 awarded, never as a balance change.
- **Status**: Pending, Approved, Adjusted, Rejected, or Auto-credited.
- **Timestamp**: the recorded submission/sync time, plus the household `workDate` when backdating is enabled.
- **User note**: the optional note from the user.
- **Parent note/reason**: required when an item is Adjusted or Rejected; otherwise absent or optional.
- **Review flag**: set on items above a `soft_review` threshold. The parent sees why the item needs inspection; the user sees that it is waiting for parent review.
- **Parent-only source details**: raw provider, linked-account reference, provider item identity, evidence and sync/run diagnostics. These fields are never returned to a normal user or rendered in the user's page.

Status derivation (display statuses; no permission change):

| Source and review outcome | Displayed status |
|---|---|
| Manual item awaiting review | Pending |
| Auto item awaiting review, including a review-first item or one flagged by `soft_review` | Pending |
| Approved at the calculated amount | Approved |
| Approved with awarded credits different from calculated credits | Adjusted |
| Rejected, with a parent note | Rejected |
| Auto-approved automated item with no parent review | Auto-credited |

An auto-approved item may be Auto-credited with 0 credits when activity was found but no credits could be awarded; show the explanation instead of hiding it. The ledger receives `creditsAwarded` exactly once, on approval or auto-credit.

All pages obtain badges, statuses, credits and notes from one server-side projection. Pages must not independently re-derive them. Newest recorded item first.

Where the shape appears:
- **User Home**: latest recent items, including Pending, Approved, Adjusted, Rejected and Auto-credited, with a link to the Calendar for the full list.
- **Parent Home**: the pending approval queue, containing both manual requests and automated items that need review.
- **Credits → Earn**: Today's work, meaning all items whose household `workDate` is today, in every status, with Log work and Check my work alongside it.
- **Calendar**: the selected day's line items and the full activity list (§8).

Rejected and Adjusted items are never hidden or deleted from history. Their parent note is visible wherever the item appears.

7.2 Cap Modes on Work Types, Daily Accounting, Time and Backdating

Each work type has a `cap_mode`:

| Mode | Configured value | What the user sees | Submission rule | Review effect |
|---|---|---|---|---|
| `hard_cap` | Required daily unit limit | "X of Y used · Z left"; "Daily limit reached" when full | A request above the remaining limit is rejected as a whole with an inline error. Never silently clamp credits or partially accept it. | Normal approval path. |
| `uncapped` | No limit | "No daily limit" | No daily-limit validation or remaining-cap error. | Normal approval path. |
| `soft_review` | Required sanity/review threshold | "Parent review after N [unit] today" and a note when a request would cross it | Never blocks or clamps; accept the full quantity with full calculated credits. | An item that pushes today's units above the threshold is accepted, marked with the review flag, and routed to Pending for parent inspection, even if the work type would normally auto-approve. |

Use one numeric threshold on the work type; its mode gives it meaning. The existing `daily_cap_units` column is that value today. It is required for `hard_cap` and `soft_review`, and hidden or ignored for `uncapped`. The label in the parent rules screen changes with the mode.

Mode recommendations:
- Use `uncapped` for core educational and schoolwork types where earning should not stop at an arbitrary ceiling (for example Khan Academy courses and schoolwork).
- Keep `hard_cap` where the household wants economy balance or fatigue control, such as chess, running, sports, lifting and chores.
- Use `soft_review` only when the household wants no hard block but wants large or suspicious volumes inspected by a parent.

Existing work types migrate without changing their configured numbers: a numeric daily limit becomes `hard_cap`; no limit becomes `uncapped`. Seeded types are not automatically reclassified by that migration. The parent can change a type's mode later.

Daily accounting:
- Units, not credits, count toward a hard limit, a soft-review threshold or the Earn Today display. Units from Pending, Approved, Adjusted and Auto-credited items count for that user, work type and household work date. Rejected and cancelled items do not. A zero-credit automated item recorded because a hard cap was already reached is informational and consumes no further units.
- Pending units count immediately, so the same work cannot be submitted twice against the remaining limit. Editing a Pending item evaluates the limit excluding that item's own previous quantity.
- A hard-cap request above the remaining units is rejected, not truncated. Pending, auto-credited and earlier items can all consume the remaining units.
- Automated activity above the remaining hard limit is never partially credited. It is recorded as a zero-credit Auto-credited line item with a "Daily limit reached" explanation and does not add units to the cap.
- An **Adjusted** item keeps the units it consumed; those units counted while it was Pending. Changing 10 calculated credits to 6 awarded credits changes only the ledger amount and balance. It does not release units or reopen the limit. To release units, the parent rejects the pending item instead of adjusting it. When a parent lowers an award, the ledger receives the awarded amount, not the calculated amount.
- Changing a work type's mode or number does not retroactively reject or re-price a Pending item. Its submitted calculation remains its snapshot; new submissions and user edits use the current configuration.

Time anchoring:
- "Today", daily limits, review thresholds, streaks and every Calendar range are evaluated in the configured household timezone. The server resolves day boundaries; browsers and the server's own timezone never decide eligibility.
- Automated provider activity that belongs to a provider day is assigned using household-timezone day boundaries. A sync run that crosses midnight does not move already-ingested activity into the wrong day.
- Automated credit is earned only for activity on the current household day inside the 07:00–23:00 earning window. Activity between 23:00 and 07:00 (sleep time) earns no credit. Aggregate provider counters (for example Keybr) discard any prior value on the first eligible sync of the day instead of re-awarding it.

Optional backdated logging:
- Backdating is disabled by default. When the household enables it, a manual Log work form may choose a `workDate` within the configured number of past household days. Future dates and dates outside the window are rejected.
- A backdated item belongs to its `workDate` for daily limits, review thresholds, Earn Today, streaks and Calendar day grouping. Its `submitted_at` and ledger time remain the actual time; show both to the parent when they differ.
- A backdated Pending item can consume the limit of the chosen past day. It still follows the normal review flow. Automated items are not manually backdated.

7.3 User Manual Work Submission Flow ("Log work")

- **Entry points**: Home and Credits → Earn both offer one "Log work" action. It opens the shared responsive dialog: a bottom sheet on phones and a centered dialog on wider screens, with focus handling and safe-area spacing. It reuses the shared AppShell/dialog conventions.
- **Work-type picker**: list active work types eligible for manual logging (`MANUAL` and `HYBRID`), grouped by unit label. Each option shows the type name, rate and unit, and its cap display: remaining units for `hard_cap`, "No daily limit" for `uncapped`, or the review threshold for `soft_review`. A full `hard_cap` type is disabled with "Daily limit reached". An auto-only type is not offered here.
- **Quantity**: a numeric input with a stepper in whole-number increments matching the selected unit. The field starts empty; the stepper starts at 1. The unit label is always visible.
- **Note**: optional user note.
- **Estimate**: live "Estimated +N credits" from the current rate, daily allowance and any applicable bonus. Label it as an estimate; final credits are set on approval. Do not preview uncapped work with a cap error.
- **Remaining eligibility**: for `hard_cap`, show "X of Y used · Z left today". For `soft_review`, show the threshold and note: "Requests above N today are sent to a parent to review." For `uncapped`, show "No daily limit".
- **Validation**: inline, plain-language errors for a missing work type, empty/zero/negative quantity, a non-numeric quantity, daily limit reached, and quantity above the remaining hard limit. The server repeats the same validation and returns a 4xx error; it never silently clamps.
- **Duplicates**: the submit button is disabled while a request is in flight. Each submission carries a server-recognized idempotency key that is reused only for retries of that same submission; a retry returns the original item instead of creating a new one. A deliberately new form submission creates a separate item and counts toward the limit.
- **Success**: close the sheet, add the new Pending item to the top of Today's work and Home recent items, and announce it. The balance does not change until approval.
- **Failure**: keep the sheet and all entered values, show the error inline and re-enable Submit.

User management of Pending items:
- The owner may **edit** a Pending manual item. Editing reopens the sheet prefilled, recalculates the estimate using the current active work type and rules, excludes the item's previous quantity from the limit check, and keeps it Pending. If a parent has already approved or rejected it, the edit is refused as a conflict and the page shows the item's current status.
- The owner may **cancel** a Pending manual item after confirmation. Cancelling removes it from the parent queue and all unified work lists, releases its units and moves no credits. It does not create a sixth displayed status; the cancellation is retained in the parent-side audit record.
- Users cannot edit or cancel Pending automated items. If the work type has been disabled since a Pending item was submitted, the user can cancel it but cannot edit it to another type or quantity.

Rejected and Adjusted items:
- A Rejected item stays visible with its parent note on every surface. "Submit again" opens a new, prefilled Log work form; it never resubmits or edits the old request. The original Rejected item remains in history. If the old work type is no longer active, the picker requires a current eligible type.
- An Adjusted item shows both "Calculated N" and "Awarded M" and the parent note. It is already credited and does not offer "Submit again", which avoids double-crediting; the user can use Log work normally for new work.

7.4 Automated Work Sync ("Check my work")

Entry and states:
- "Check my work" is available on Credits → Earn. It runs the existing active linked accounts for the signed-in user and never lets one failing account hide another account's successful items.
- **No linked accounts**: show a short explanation and a link to Accounts; do not start a run.
- **Loading**: disable the button, show a spinner and "Checking linked accounts…", and keep today's existing items visible. Repeated taps while loading do not start a second run.
- **Success result**: show a summary above the line item list:
  - "X new items credited · +N credits" for Auto-credited items and the credits they added.
  - "X new items sent for parent review" for Pending items from review-first or soft-review sources.
  - "No new activity found" when the run succeeded and created no items.
  - For zero-credit items, say "X new items recorded · 0 credits added" and identify the reason (for example, the daily limit was reached). Never report zero-credit activity as no activity.
  - **Partial failure**: show the successful items and summary first, then one friendly result line per failed source. **Total failure**: show a clear error, a retry action and a path to Log work; do not remove existing items or change balances.
- **Last synced**: on Credits → Earn, show a "Last synced" line for each automated source with an active linked account, in household time. It reflects that source's most recent successful sync. Before any success, show "Not synced yet". A failed attempt shows an error note but never advances "Last synced".
- New items appear immediately in Today's work, Home recent items and Calendar. Raw run/provider logs remain available only to parents on Automation Logs and parent-only detail.

Server-side deduplication and idempotency:
- Every provider item is ingested under a durable identity. For event sources it is the provider's stable item/event id together with the user, linked account, provider and work type. For aggregate-only sources (for example cumulative minutes), it is the monotonic per-account, per-work-type watermark delta; already-consumed delta is never awarded again.
- The identity (or advanced watermark) is stored in the same transaction as the work_submissions row and its credit_ledger entry. A unique constraint on the identity makes a duplicate attempt a no-op. If either write fails, neither is committed and the watermark does not advance.
- Re-running "Check my work" must create no submission and no ledger entry for an already-ingested provider item, whatever that item's current status is. In particular, a Rejected or cancelled automated item must not be recreated on the next run.
- Concurrent checks for the same user/account must either serialize or rely on the same unique identity so only one run can ingest an item. A partial run advances only successfully ingested accounts/items.
- Manual submissions are never deduplicated against automated evidence. The reverse also holds; there is no automatic matching of a manual log to provider activity.

7.5 Parent Queue and History Alignment

- Parent Home pending cards use the unified line-item shape: badge, work type, quantity/unit, calculated credits, timestamp, user note, and the review flag when present. They sit in the same Bottom Sheet/dialog pattern on phones.
- Actions:
  - **Approve**: approve at the calculated amount. No note is required.
  - **Adjust credits & approve**: enter the awarded amount, non-negative integer, plus a required parent note. If the amount equals calculated, the result is Approved; otherwise it is Adjusted.
  - **Reject**: a required parent note explains why; the item becomes Rejected with 0 awarded.
- After an action, remove the card from the queue, update the pending count and announce the result. The resulting line item is visible in Calendar and in the user's history; the user sees the parent note.
- Parents can open parent-only source details on an item (raw provider references, evidence, sync details). Users never receive those fields.
- Parents do not log work on a user's behalf. "Adjust credits" remains the separate direct ledger correction with its mandatory reason; it does not create a work line item or count toward caps.

7.6 Edge Cases, Server Tests and Mobile QA

Edge cases:
- **Duplicate manual submissions**: a retried/double-tapped request returns the original item. A deliberately new identical request is allowed as a new item and counts toward the cap; items are not silently merged.
- **Disabled or edited work type after a Pending item**: the Pending item remains reviewable with its original calculation and snapshot; it is not auto-rejected. New Log work cannot select an inactive type, and editing a still-active Pending item re-estimates under current rules. A parent can still approve, adjust or reject.
- **Zero-credit automated sync**: activity is shown as a line item with 0 awarded and an explanation, and the summary distinguishes it from "No new activity found".
- **Rejected visibility**: Rejected items remain visible with their reason, count as released units, and can be retried as a new request; the old item is never resurrected.
- **Concurrent review/edit**: if a parent acts before a user's edit or cancel, the later attempt receives a conflict and refreshes to the current status.
- **Cap boundaries**: house-timezone midnight and DST transitions, backdated items affecting a past day, pending units counting, rejected/cancelled units releasing, and Adjusted items keeping consumed units.
- **Privacy**: raw provider identifiers, evidence and sync diagnostics are absent from user API responses and DOM; parent notes and user-visible source badges remain present.

Server test requirements:
- Normalized line-item fields and statuses for every manual/auto and pending/approved/adjusted/rejected/auto-credited combination, including zero-credit auto items.
- Manual validation: missing/zero/negative/non-numeric quantity, hard cap rejection without clamping, uncapped acceptance, soft-review flag and routing, inactive type rejection.
- Daily accounting: pending counts, rejected/cancelled release, edit excludes its own quantity, Adjusted leaves units consumed while the ledger receives only awarded credits, mode/threshold changes affect only new submissions and edits.
- Idempotent manual submit; duplicate intentional submit allowed; duplicate auto sync under repeated and concurrent runs is a no-op; rejected auto items never reappear; watermark only advances after a committed ingest.
- Parent note required for Adjusted/Rejected; straight approval unchanged; user reads strip raw source details; users cannot read another user's items.
- Household timezone and optional backdating boundaries.

Mobile QA acceptance checks (alongside the Calendar checks in §8):
- Log work opens as a bottom sheet from Home and Credits → Earn; the picker shows the correct cap display for `hard_cap`, `uncapped` and `soft_review`; the stepper/unit, estimate and inline errors work at phone width.
- Uncapped types never show a remaining-cap error; hard-capped requests over the limit are blocked; soft-review requests are accepted and visibly sent to review.
- Submit is disabled while in flight; double tap creates one item; success appears in Today's work and Home; failure keeps the sheet.
- Pending manual edit/cancel, auto-pending restrictions, Rejected "Submit again" and Adjusted no-resubmit behavior are visible and behave as specified.
- Parent note is visible on Rejected and Adjusted items after reload and from the parent's action.
- Check my work loading, credited summary, review-only summary, no-activity, zero-credit and failure states; Last synced per source updates only on success.
- Automated items appear alongside manual items in Credits → Earn, Calendar Day and the activity list.
- Parent mobile queue approve/adjust/reject updates the user-facing item; parent-only raw details are never visible to the user.

8. Calendar Multi-Range Views and Per-User Scoping (`/calendar`)

8.1 One route, shared by both roles

- There is one `/calendar` route. The previous split between an admin calendar and a user history page is replaced by this shared views model; activity details use the unified work line item (§7.1).
- Users see only their own records and have no Viewing control. The server rejects any request from a user for another user's data.
- Parents get the existing Viewing control: `All users` or one selected user. The selection applies to every Calendar view and is enforced server-side.
- The view switcher offers `Day`, `3–4 Days`, `Week` and `Month`. On a first visit with no saved preference, the default is `Day`, including at viewport widths below `md`.
- The chosen view is persisted per viewer and remembered until changed. A stored choice is not auto-changed because the viewport changes. The selected date is kept when switching views and is represented in the URL so refresh/back keeps context. Previous/next period and Today controls are available in every range view.
- Every range is computed in the configured household timezone. Work items are placed on their household `workDate` (which equals submission date unless optional backdating is active). Range summaries and the Day items come from the same read model so they cannot disagree.

8.2 View definitions and density

| View | Window | Main content | Phone density rule |
|---|---|---|---|
| **Day** | The selected household day | Credits/earned breakdown, submissions, unlocks, parent adjustments/unblocks and the unified work line items, newest first, including Rejected/Adjusted notes | Single column; cards stack; no fixed-width table |
| **3–4 Days** | Rolling short window ending on the selected day | Compact day columns for momentum, with per-day totals/markers and a selected-day detail below | Three columns on phones; four columns at `md+`. No line-item text inside columns. Tap a day to select it and inspect its detail without leaving the view |
| **Week** | The calendar week containing the selected day | Earn, Burn and Streak summary; seven-day strip with compact daily totals/markers; day drill-down | Summary sits above the grid; tapping a day selects it and shows its detail below or through an "Open day" action. No text walls inside grid cells |
| **Month** | The calendar month containing the selected day | Density/status markers only: earned, unlocked, parent-blocked; no raw line-item text in cells | Seven equal columns across the content width. Tap a day to open its detail (inline panel or sheet). Markers and legend, not names, carry user identity |

The Week starts on Monday in the household timezone. The Month grid aligns to the same week start. Days outside the selected month, if shown for alignment, are muted and not selectable.

8.3 Summary and marker definitions

- **Earn**: sum of `creditsAwarded` for work items with a household `workDate` in the range and a status of Approved, Adjusted or Auto-credited. Pending and Rejected items do not count.
- **Burn**: credits spent on access redemptions in the range. Direct parent deductions are not burn; they appear as adjustments in the Day detail.
- **Streak**: consecutive household days ending on the selected day with at least one work item that awarded more than 0 credits. Pending, Rejected and zero-credit-only days do not count; a day with no qualifying award ends the run.
- **Earned density (Month)**: a relative dot/shade density for the credits awarded that day, scaled against the busiest day in the visible month. It is not a raw amount printed in the cell; the exact value is in the day detail and accessible label.
- **Unlocked (Month)**: at least one access redemption or manual bypass was active for that user at any point during the household day.
- **Parent-blocked (Month)**: a parent force-block was applied to that user, or to one of their devices, during the household day. This requires retained force-block history/interval records; the current schema stores only the present flag (§9).
- Under `All users`:
  - Day groups items by user.
  - 3–4 Days shows each day's compact per-user markers and a per-user selected-day detail.
  - Week shows household Earn/Burn totals plus compact per-user rows for Earn, Burn and Streak. There is no single aggregate streak.
  - Month shows per-user markers. Each user has a stable colour and a shape/initial; the legend maps them to names. Markers are never the only carrier of meaning; each has an accessible label naming the user and state. If more users are active on a day than fit in a cell, show a bounded number of markers and a `+N` indicator whose day detail lists everyone.

8.4 Mobile and accessibility rules

- No page-level horizontal scrolling at 320px or 360px. The view switcher may wrap into a compact two-row/grid arrangement; it must not require horizontal scrolling. Day cells and view controls have at least a 44px touch height where the viewport allows, and every day in a range grid is tappable.
- Month and range-view cells contain only short marks/totals, never paragraph text or line-item cards. Long content is disclosed in the selected-day detail.
- Density and state are never communicated by colour alone: pair colour with icon/shape/initial, an accessible label and a legend. Screen-reader labels name the day, user (when viewing All users), and state/count.
- Keyboard users can change view, move date focus, select a day, open/close its detail and reach Previous/Next/Today. Opening day detail moves focus sensibly and closing returns it to the day.
- Empty days and empty ranges say what they mean without pretending zero; loading and error states keep the selected view and date.

8.5 Verification requirements

Server/read-model tests:
- Role scoping for users and the parent Viewing selection across all views; a user cannot query another user's range or items.
- Household-timezone range boundaries, including midnight, DST, week and month edges; backdated items appear under their work date.
- Earn/Burn/Streak and Month markers agree with the same day's line items; pending/rejected excluded from Earn; Adjusted uses awarded amount.

Mobile QA checks at 320px, 360px and desktop widths:
- Switching Day / 3–4 Days / Week / Month works by touch and keyboard; first mobile visit defaults to Day; a changed view persists for that viewer and survives a viewport change.
- No page-level horizontal scroll in any view or at any of the three widths; the switcher fits without horizontal scrolling; Month has no raw line-item text in cells.
- Day shows unified manual and automated line items newest first and all statuses; Rejected/Adjusted notes are visible.
- 3–4 Days uses three columns on phone and four at `md+`, and tap-to-inspect selects a day.
- Week shows Earn/Burn/Streak and a working day drill-down; All users shows per-user rows and no ambiguous aggregate streak.
- Month shows earned/unlocked/parent-blocked markers, with a legend and accessible labels. All users uses per-user indicators rather than names in cells and handles `+N` overflow.
- Parent Viewing changes all four views; user has no Viewing control. Empty, loading and error states behave; focus returns after day detail closes.

9. Assumptions to confirm

These are product/data choices or current-model gaps that need the owner's confirmation before implementation. They are flagged in the specification rather than silently treated as settled:

1. **Cap data and accounting**: existing numeric limits become `hard_cap` and existing unlimited types become `uncapped`; seeded types are not automatically reclassified. `hard_cap` changes from today's silent partial clamping to rejecting the whole request. Caps count units; Adjusted items keep consumed units and only change awarded credits/ledger. This needs schema/API follow-up (`cap_mode`, current threshold field reused, separate calculated/awarded values).
2. **`soft_review` routing**: one threshold per work type, with the existing numeric field reused. Above-threshold submissions are accepted with full calculation and routed to Pending parent review even when the source would auto-approve. Confirm that flagged auto items should be held for review rather than auto-credited with a flag.
3. **Zero-credit automated items**: hard-capped automated activity beyond the remaining cap is not partially credited. It is recorded as a zero-credit Auto-credited line item with an explanation, consumes no further units, and its provider identity is marked ingested so it does not reappear. Confirm that recording it is preferable to dropping it.
4. **Manual logging rules**: only active MANUAL/HYBRID work types are offered; units are whole numbers; hard over-cap requests are rejected; work types are grouped by unit label. A parent note is required for Adjusted/Rejected items. Users can edit/cancel Pending manual items but not auto-pending items; cancelled items disappear from the work lists instead of adding a sixth status. "Submit again" is offered only on Rejected items. Parents cannot log work on a user's behalf. These choices may need API/schema follow-up (idempotency key, edit/cancel state, preserving parent notes).
5. **Calendar semantics**: the 3–4 Days window is three columns on phones and four at `md+`; weeks start Monday; Burn counts redemption spending only; Streak ends on the selected day; the view preference is saved in the browser for that viewer only, not synced across devices.
6. **Historical markers**: the Month "parent-blocked" marker needs force-block history that the current schema does not keep. Before implementation this requires an event/interval history source so past days can be shown truthfully.
7. **Backdating**: off by default; when enabled, an allowed manual `workDate` drives caps, review thresholds, streaks and Calendar grouping, while the actual submission and ledger timestamps remain real.
