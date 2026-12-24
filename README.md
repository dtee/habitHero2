# Habit Hero

Self-hosted, credit-based parental control and reward platform. Translates daily productive habits (Khan Academy, Keybr, chess, math) into credits that redeem for time-boxed internet access, enforced via AdGuard Home + OPNsense.

## Stack

- **Backend**: Node.js 20 + TypeScript, Express, PostgreSQL 18
- **Frontend**: React 18 + Vite + Tailwind CSS
- **Browser automation**: Playwright (Browserless WSS or local chromium)
- **Scheduler**: node-cron (30s enforcement tick)

## Quick Start

```bash
# Install dependencies
npm install

# Apply schema to both databases
psql "$DATABASE_URL" -f server/src/db/schema.sql

# Existing password-auth database: apply the OIDC migration once
psql "$DATABASE_URL" -f server/src/db/migrations/001-oidc-auth.sql

# Existing single-link database: apply the multi-account migration once
psql "$DATABASE_URL" -f server/src/db/migrations/002-user-accounts.sql

# Existing database: apply the device/AdGuard client migration once
psql "$DATABASE_URL" -f server/src/db/migrations/004-device-sync.sql

# Existing database: apply the account-sync trigger migration once
psql "$DATABASE_URL" -f server/src/db/migrations/005-account-sync-trigger.sql

# Existing database: apply the Khan activity + auto-approve migration once
psql "$DATABASE_URL" -f server/src/db/migrations/006-khan-activity-auto-approve.sql

# Existing database: apply the Lichess minutes + puzzles migration once
psql "$DATABASE_URL" -f server/src/db/migrations/007-lichess-minutes-puzzles.sql

# Existing database: apply the early-bird bonus migration once
psql "$DATABASE_URL" -f server/src/db/migrations/008-early-bird-bonus.sql

# Existing database: apply the work submission / cap mode migration once
psql "$DATABASE_URL" -f server/src/db/migrations/009-work-submission-spec.sql

# Existing database: apply the manual idempotency + force-block history migration once
psql "$DATABASE_URL" -f server/src/db/migrations/010-idempotency-force-history.sql

# Existing database: apply the work-categories migration once
psql "$DATABASE_URL" -f server/src/db/migrations/011-work-categories.sql

# Seed initial data (work types, packages, whitelist)
npx tsx server/src/db/seed.ts

# Development (two terminals)
npm run dev:server   # Express API on :3000
npm run dev:web      # Vite dev server on :5173 (proxies to :3000)

# Production build
npm run build
node server/dist/index.js
```

## Environment

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | PostgreSQL connection string |
| `SESSION_SECRET` | Express session signing secret |
| `APP_SECRET` | AES key for encrypting settings secrets |
| `PORT` | Server port (default 3000) |
| `OIDC_ISSUER_URL` | Pocket ID issuer (default `https://id.toptee.win`; discovery at `/.well-known/openid-configuration`) |
| `OIDC_CLIENT_ID` | Pocket ID OIDC client ID |
| `OIDC_CLIENT_SECRET` | Pocket ID OIDC client secret |
| `OIDC_REDIRECT_URI` | Callback URL, e.g. `https://habithero.home.toptee.win/auth/callback` |
| `OIDC_SCOPES` | Requested scopes (default `openid profile email groups`) |
| `OIDC_ADMIN_GROUP` | Pocket ID group that maps to role `admin` (default `admin`) |
| `OIDC_USER_GROUP` | Pocket ID group that maps to role `user` (default `user`) |

The server reads these variables from the process environment, and also loads a
`.env` file in the repository root when present (real environment variables win).
Never commit `.env` or secrets.

## Authentication (Pocket ID OIDC)

Habit Hero no longer stores local passwords. All browser pages require a Pocket ID
login using OpenID Connect Authorization Code Flow with PKCE (`S256`):

1. An unauthenticated request to any app page gets a `302` to `/auth/login`, which
   redirects to Pocket ID. There is no local login form.
2. `/auth/callback` validates `state`, `nonce`, PKCE `code_verifier`, the ID token
   signature (JWKS), issuer, audience and expiry. Failures render an error page
   with a **Try again** button instead of redirecting (no redirect loops).
3. The session is a 30-day `HttpOnly`, `Secure`, `SameSite=Lax` cookie. Set
   `COOKIE_SECURE=false` only for local HTTP testing.
4. Users are keyed by Pocket ID's immutable `sub` claim (`users.external_id`),
   not email. `email`, `display_name` and role sync on every login.
5. Group mapping: `OIDC_ADMIN_GROUP` -> `admin` (full access),
   `OIDC_USER_GROUP` -> `user` (standard access). Accounts in neither group get
   `403 Forbidden` and are not created. Standard users also get `403` on every
   `/api/admin/*` route, admin mutation and `/admin` page.
6. `POST /auth/logout` destroys the local session and clears the cookie.

Integration credentials (AdGuard, OPNsense, Browserless) are stored in the `settings` table, editable via `/admin/settings` — not in env files.
Per-user external accounts are stored in `user_accounts` and editable via `/admin/users` (admins manage any user) and the **Linked Accounts** page at `/accounts` (every signed-in user manages their own). The provider field is a dropdown limited to providers with a crawler adapter. A user may link multiple accounts per provider (multiple Keybr profiles, multiple Khan Academy accounts, multiple Lichess usernames). Each account has its own watermark. Per-account **Sync** collects today's work, awards credits for that account, and shows the site's collected attributes; "Check My Work" loops over all active accounts of the signed-in user and reports each result separately (credited, sent for review, zero-credit, no activity, or per-source error). Credits → Earn also shows each automated source's **Last synced** time, which only advances after a successful sync. Repeated or concurrent checks are deduplicated per provider item, so already-ingested, rejected or cancelled activity never reappears. Active linked accounts are also synced automatically at 07:00, 09:00, 11:00, 13:00, 15:00, 17:00, 19:00, 21:00 and 23:00 (household timezone from settings, read at server startup). Only activity from the current household day inside the 07:00–23:00 earning window counts; work done between 23:00 and 07:00 (sleep time) earns no credit. Keybr discards any counter carried over from the previous day on its first eligible sync.

- **Keybr**: add the profile URL (public page).
- **Khan Academy**: add a username/profile URL for reference plus that account's session cookies JSON. Cookies are encrypted at rest and never returned by the API; refresh them in `/admin/users` when the check reports an expired session.
- **Lichess**: add the Lichess username (checked through the public Lichess games and activity APIs). Chess time pays 1 credit per minute (cap 60 minutes/day, auto-approved); solved puzzles pay 1 credit per puzzle under the `Chess Puzzles (Lichess)` work type (cap 10 puzzles/day, auto-approved). Corresponding `Chess (Lichess / Chess.com)` remains HYBRID because Chess.com is manual only.

## Architecture

```
specs/                    # Product & technical specifications
server/                   # Express + TypeScript backend
  src/db/schema.sql       # Fresh PostgreSQL schema (source of truth)
  src/db/migrations/      # Incremental database migrations
  src/db/seed.ts          # Idempotent seed data
  src/api/routes.ts       # All REST endpoints
  src/auth/               # OIDC login/callback/logout routes
  src/services/           # Credit ledger, OIDC/auth, AdGuard, OPNsense, settings
  src/enforcement/        # RuleBuilder, SyncService, scheduler
  src/crawlers/           # Provider adapters (Keybr, Khan Academy, Lichess) + account loop
web/                      # React + Vite + Tailwind frontend
  src/pages/              # Kid portal, admin console
```

## Credit Economy

See `specs/credit-economy.md` for the full table. Summary:
- 1 credit = 1 minute of internet
- Daily earning ceiling ~112 credits (~1.9h internet)
- Work types can carry an **early-bird bonus** (time window + credit multiplier, e.g. Khan fractions 2× before 11 AM), configured in Admin → Work & Credit Rules. The daily cap still counts units, so bonuses never inflate the daily limit.
- Work types carry a **cap mode** (Admin → Work & Credit Rules):
  - `hard_cap` — required daily unit limit; a submission above the remaining limit is rejected (never silently clamped).
  - `uncapped` — no daily limit ("No daily limit").
  - `soft_review` — never blocks; items above the review threshold are credited in full and routed to Pending parent review, even for auto-approve sources.
- Caps count **units, not credits**. Pending items count; rejected/cancelled items release units; an **Adjusted** item keeps its consumed units and only changes awarded credits/ledger. Calculated and awarded credits are stored separately.
- Fixed blocks (Morning/Afternoon/Evening) at bulk discount vs flexible chunks
- No stacking; unused minutes not refunded; indefinite rollover

## Work Submissions & Calendar

Manual work ("Log work") and automated sources share one unified work line item on Home, Credits → Earn, the parent approval queue and the shared **`/calendar`** route. Manual logging is idempotent per form opening, supports whole-number quantities, and can optionally be backdated when `backdating.enabled_days` is set above 0 (off by default). Parents approve at the calculated amount, or adjust/reject with a required note; users can edit or cancel their own Pending manual items and resubmit Rejected ones.

Work types are grouped into **admin-managed categories** (Admin → Work & Credit Rules → Categories): add, rename or delete categories, and assign each work type to one. The Log work sheet groups manual work types by category (uncategorized types fall under "Other"), so kids can find their work fast. Deleting a category never deletes work types — they simply become uncategorized.

`/calendar` works for both roles with **Day**, **3–4 Days**, **Week** (Monday–Sunday) and **Month** views; the chosen view is remembered per viewer in the browser. Users see only their own data; parents can view All users or one selected user. Week shows Earn, Burn and per-user Streak; Month shows earned-credit density, unlocked and parent-blocked markers with a legend and accessible labels. The selected-day detail lists the unified line items, credits by work type, redemptions, emergency unblocks and parent adjustments. See `specs/spec.md` §7–§8 for the full contract.

## Enforcement Flow

1. Kid redeems credits → ledger debit + redemption row
2. Scheduler (configurable cadence, default 5 min) activates/expires redemptions and manual bypasses
3. RuleBuilder computes per-device desired AdGuard rules from DB state
4. DeviceSync keeps managed `hh-<device-name>` AdGuard clients in sync
5. SyncService pushes `$client=<name>` rules to AdGuard Home and verifies the read-back
6. Manual bypass (emergency unblock) is a separate state machine — never touches credits
7. "Unblock Forever" writes a marker into AdGuard's user rules (`! hh:forever-unblock <client> <timestamp>`) so every instance sharing this AdGuard knows the device is intentionally unblocked and will not auto-reblock it. A UI Block (force-blackout) still wins and removes the marker. The enforcement cadence is configurable in Admin → Settings.

## Devices & AdGuard Clients

See `specs/device-management.md` for the full contract. Summary:

- Habit Hero owns device records: owner, group, internal IP, MAC, and a unique
  `hh-<device-name>` AdGuard client name.
- Successful logins record the client IP in `device_sightings`. Only internal
  LAN IPv4 (`10.x`, `172.16-31.x`, `192.168.x`) can register/update a device;
  the first time that IP is seen for a user, Habit Hero looks up the MAC in
  OPNsense ARP. External and loopback IPs are recorded but never sent to
  OPNsense or AdGuard.
- The OPNsense API key needs the **Diagnostics: ARP Table** privilege for
  `GET /api/diagnostics/interface/getArp`.
- Habit Hero creates/updates one AdGuard persistent client per active,
  configured device using the device MAC and internal IP (AdGuard rejects
  duplicate client IP/MAC) and generates per-device rules:
  `@@||domain^$client=<name>` for group whitelist domains and
  `||*$client=<name>` when the device is blocked. Old group `$ctag` rules are
  replaced on sync. Manual (non-`hh-`) AdGuard clients are never modified
  unless they share an IP/MAC with a registered device; then sync adopts them
  in place by renaming them to `hh-<device>` (AdGuard v1.0.2 rejects duplicate
  client IP/MAC) and can backfill a missing device MAC from the legacy client.
- Admins can configure a device IP manually, block/unblock one device, block all
  devices of a user, or unblock all devices of a user. Force-block at device,
  user, or group level wins over manual bypasses and forever-unblock markers; an
  active credit redemption overrides the force-block and unlocks all of the
  redeeming user's active devices until the pass ends (the force-block flag
  stays set and applies again after the pass expires).
  A "forever" unblock writes a cross-instance marker into AdGuard's user rules
  (`! hh:forever-unblock <client> <timestamp>`) so the device is not auto-reblocked
  by another instance; a UI Block (force-blackout) still wins and removes it.
- `/admin/devices` has **Check devices** (read-only comparison against AdGuard
  clients, live rules, and OPNsense ARP) and **Sync devices to AdGuard**
  (reconciles managed clients, pushes/verifies rules, removes stale `hh-`
  clients, and fills missing MACs).
- `/admin/devices` also has **Sync MAC from OPNsense**, which reads OPNsense ARP
  and ISC DHCPv4 leases/static mappings and updates existing devices: a device
  MAC is mapped to its OPNsense IP (static lease preferred), or a device IP is
  mapped to its OPNsense MAC, with conflicts reported instead of overwritten.
- **Sync State from AdGuard** reads AdGuard's live user rules and updates each
  device's stored `adguard_state` (Blocked when its `||*$client=<client-name>`
  catch-all rule is present, otherwise Unlocked) plus its sync timestamp.
- The enforcement sync cadence is configurable in **Admin → Settings**
  (`Enforcement Sync Cadence (minutes)`, default 5). Redemption and bypass
  creation push immediately, so the cadence only affects expiry and the periodic
  re-check / retry.
