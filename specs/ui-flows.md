# Habit Hero — UI Flows v1 (Admin + Raiden)

Companion to `credit-economy.md`. All numbers below reference the seeded defaults there.

> **Canonical work rules:** Work submissions, cap modes, automated-sync deduplication, the unified work line item, and Calendar views are specified in `spec.md` §7–§9. This file summarises the flows only; where a summary here differs, `spec.md` is authoritative. The shared AppShell, breadcrumb, permission, and credit-rate rules are unchanged.

## 0. Auth & Roles
- Pocket ID OIDC login (Authorization Code Flow + PKCE S256). No local password form or signup UI: unauthenticated app pages 302 to `/auth/login`, which starts Pocket ID authorization.
- `/auth/callback` verifies state, nonce, PKCE verifier, ID-token signature/issuer/audience/expiry, and maps groups on login: admin group → `admin`, user group → `user`, neither → 403 error page. Failure pages show a retry button and never auto-redirect.
- Session cookie is HttpOnly, Secure, SameSite=Lax, 30 days. `POST /auth/logout` clears it. Server-side role checks return 403 to `user` on every admin API route/mutation and `/admin` page.
- Users are keyed by Pocket ID `sub` (`users.external_id`); `email`, `display_name` and role sync each login. Kid portal is mobile/tablet-first, admin console is phone-friendly.

## 1. Raiden Flow — built around "unlock internet"

### Home (`/`) — the "can I unlock?" dashboard
- **Internet Status Banner**: `Blackout Mode — study sites open` OR `Internet Unlocked — 42 min left` with live countdown.
- **Balance card**: Available Credits (big), Lifetime Earned.
- **Earn Today strip** (the motivating part): one row per work type showing progress toward its daily cap and credits still earnable, e.g.
  - Keybr: `12 / 30 min used — up to +18 credits today`
  - Khan Fractions: `3 / 8 exercises — up to +10 credits today`
  - `uncapped` work types show `No daily limit`; `soft_review` types show their parent-review threshold instead of a remaining cap (`spec.md` §7.2).
- **Recent work**: the latest unified manual and automated work line items, newest first (`spec.md` §7.1).
- Quick actions: **Check My Work (Auto)** · **Log work** · **Redeem Credits**.

### Credits → Earn
- Catalog cards sorted by credits-per-unit ("Top Earner" badge). Each shows its cap mode: remaining units for a `hard_cap`, `No daily limit` for `uncapped`, or the review threshold for `soft_review`.
- **Log work** opens the shared mobile-first sheet: work-type picker, quantity stepper/input, optional note, live estimated credits and inline cap errors. It creates a `PENDING` manual item. Pending manual items can be edited or cancelled; auto-pending items cannot (`spec.md` §7.3).
- **Check my work** runs over every active linked account of the signed-in user. It shows loading, credited/review/zero-credit/no-activity summaries and friendly per-source failures, plus a per-source **Last synced** line. No linked accounts points to Accounts (`spec.md` §7.4). The underlying contract is in §3 below.
- **Today's work** lists today's manual and automated line items together, newest first, including Pending, Approved, Adjusted, Rejected and Auto-credited items. Rejected and Adjusted items show the parent note; "Submit again" is offered only for Rejected items.

### Redeem / Unlock (`/store`) — Raiden-initiated unlock flow
1. Store lists all packages from `access_packages` with exact credit cost, "fits your balance ✓/✗", and exact unlock→relock times.
2. Raiden taps a card → confirmation modal shows: cost, balance after, **unlocks at HH:MM, relocks at HH:MM**.
3. Confirm → ledger debit + redemption row `ACTIVE` (or `SCHEDULED` if fixed window hasn't opened) → scheduler/AdGuard sync applies rules → Home banner flips to countdown.
4. If a pass is already SCHEDULED/ACTIVE: store cards are disabled with "Internet unlock in progress — X min left". No stacking (per economy rules).
5. Redemption never extends past `window_end` for fixed blocks; unused minutes are not refunded.

### Calendar and activity (`/calendar`)
- One shared Calendar route with **Day**, **3–4 Days**, **Week** and **Month** views. Day shows the breakdown plus unified manual and automated line items; wider views use compact summaries and markers with tap-to-inspect day detail. The view defaults to Day on a first mobile visit and is persisted per viewer (`spec.md` §8).
- Rejected and Adjusted work remains visible with its parent note. Parents use the `Viewing` control for All users or one user; users see only their own data.

## 2. Admin Flow (Parent Console)

### Console navigation (all `/admin/*` pages)
- Every admin page shares one layout: a **left sidebar** on desktop listing all pages (Overview, Calendar, Devices, Whitelist, Rules, Automation Logs, Users & Links, Settings) with the current page highlighted, plus a **Log out** button at the bottom.
- On phones the sidebar collapses to a **Menu** button at the top; tapping it opens the same list as a dropdown, and it closes automatically after a page is chosen.
- A **breadcrumb** (`Admin › <current page>`) sits above each page, with `Admin` linking back to the Overview.
- Navigation is one click from any page — no browser back button needed to move between pages.

### Overview (`/admin`)
- **Approval Queue**: pending manual and review-first/flagged automated items as unified work line-item cards. Actions are **Approve**, **Adjust credits & approve** (awarded amount + required parent note) and **Reject** (required parent note), using the responsive sheets on phones (`spec.md` §7.5). Auto-approved work types skip this queue unless a `soft_review` threshold flags the item for review.
- **Enforcement Status card** (top of page): a single glance answers "are we in blackout mode right now?"
  - Headline line, green when unlocked and red when blocked, reflects the **live AdGuard rule state** when AdGuard is reachable (falling back to this server's DB desired state only when it is not):
    - `BLOCKED MODE — all N devices blocked` when every managed device is blocked.
    - `PARTIALLY BLOCKED` when some devices are blocked and some unlocked.
    - `UNLOCKED — internet open for at least one device` when every managed device is unlocked.
  - Per-user sections with per-device rows: device name, state chip based on the live AdGuard `$client` rule state (`Blocked` / `Unlocked (pass)` / `Unlocked (bypass)` / `Force blackout` / `No AdGuard client`), and the reason (`Device force-block`, `User force-block (all devices)`, `Group force-blackout`, `Morning Block until 11:00`, `Emergency: online class until 21:45`). When this server's DB desired state and live AdGuard state differ, the row explains the mismatch and tells the admin to press Sync to AdGuard Now.
  - Per-user **Block all** / **Unblock all** actions; per-device **Block** / **Clear block** / **Unblock** actions. Force-block at device, user, or group level wins over bypasses; an active credit redemption overrides the force-block and unlocks the device until the pass ends, and the row notes the override. An individually force-blocked device stays blocked during a user-level bypass.
  - Sync footer: `Rules last pushed <time> ✓` or `Rules NOT pushed (<error>) — last push failed, AdGuard may be stale`.
  - `Refresh` button re-pulls the status without reloading the page.
  - This card is backed by `GET /api/admin/network-status`, which computes the desired rules from the DB (same function the sync pushes to AdGuard) **and** compares them with the rules AdGuard actually has right now.
  - **Sync to AdGuard Now** always forces reconciliation of managed `hh-` clients and a push of desired per-device rules, reads back AdGuard's live rules to verify them, and reports if another server instance overwrote them. Background scheduler ticks only push when the desired rules changed (or the last push failed), so two instances sharing one AdGuard (dev + prod) do not overwrite each other every 30 seconds.
- **Network Status card**: AdGuard connectivity (`Connected`/`Unreachable`), OPNsense connectivity, active passes and emergency bypasses with their end times, last sync timestamp.
- **Quick Override**: Grant 15m Bonus · Force Blackout Now · Emergency Unblock (see below).

### Calendar (`/calendar`)
- Replaced by the shared multi-range Calendar in `spec.md` §8: Day, 3–4 Days, Week and Month, with the parent `Viewing` control and user-only self scoping. Day contains the detailed breakdown and unified work line items; Week adds Earn/Burn/Streak summaries; Month carries only compact earned/unlocked/parent-blocked markers.

### Users & Linked Accounts (`/admin/users`)
- Lists every user (admin + user) with username/email, display name, role, and last login.
- Per user: cards for all linked accounts (`provider`, optional `label`, identifier/URL, active/inactive, whether a session secret is saved, last updated), plus **Add account**, **Edit**, **Cancel**, and **Remove** actions keyed by account id.
- Multiple accounts per provider are allowed (for example two Keybr profiles or two Khan Academy accounts). Duplicate `(user, provider, identifier)` entries are rejected with 409.
- Add: pick or type a provider slug (suggestions: `keybr`, `khan_academy`, `lichess`), optional label, identifier (Keybr/Khan profile URL or Lichess/Khan username), and for Khan Academy a write-only session-cookie JSON field → `POST /api/admin/users/:id/accounts`.
- Edit: `PATCH /api/admin/users/:id/accounts/:accountId`; leaving the Khan cookie field blank keeps the saved session. Remove: `DELETE /api/admin/users/:id/accounts/:accountId`.
- Each account feeds "Check My Work (Auto)"; removing or deactivating one stops it from being checked without affecting the other accounts.
- Account changes are written to `audit_logs` (`USER_ACCOUNT_CREATED` / `USER_ACCOUNT_UPDATED` / `USER_ACCOUNT_DELETED`) without secret values.

### Devices (`/admin/devices`) · Whitelist (`/admin/whitelist`) · Rules (`/admin/rules`) · Automation Logs (`/admin/automation`) · Settings (`/admin/settings`)
- **Devices** (`/admin/devices`):
  - Habit Hero owns the device list and configures AdGuard itself. Each active, configured device has a persistent AdGuard client named `hh-<device-name>` (sanitized, unique) with its internal LAN IP and MAC, targeted by rules using `$client=<client-name>`. AdGuard rejects duplicate client IP/MAC, so an overlapping legacy client is adopted in place.
  - Logins record the client IP: internal LAN IPv4 (`10.x`, `172.16-31.x`, `192.168.x`) can register/update a device and lookup the MAC in OPNsense ARP on the first sighting for that user; loopback and external IPs are recorded as sightings only (external shown per user) and never looked up in OPNsense or sent to AdGuard.
  - Add-device form lets admins configure a device for a user, including its internal IP and optional MAC (blank MAC tries OPNsense). Edit/Remove and active toggle.
  - **Sync MAC from OPNsense** pulls OPNsense ARP/static-lease identity mappings into existing devices (MAC→IP, or IP→MAC), reports conflicts, and re-syncs changed AdGuard clients/rules.
  - **Sync State from AdGuard** reads AdGuard's live Filter rules and updates each device's stored Blocked/Unlocked state with a last-synced timestamp.
  - Per user: external IP(s), **Block all devices** / **Unblock all devices**. Per device: **Block**, **Clear block**, **Unblock** (duration/forever + reason modal), Edit, Remove.
  - **Check devices** (read-only) compares Habit Hero with live AdGuard clients, live rules, and OPNsense ARP, listing drift/orphans/conflicts. **Sync devices to AdGuard** fills missing MACs, reconciles managed `hh-` clients, adopts a legacy manual client that shares a registered device's IP/MAC by renaming it to `hh-...` in place (AdGuard rejects duplicate IP/MAC), pushes/verifies rules, and deletes stale `hh-` clients. Unrelated manual AdGuard clients are never modified.
- As specified in `spec.md` §3.B, plus **Settings**: AdGuard Home base URL + API credential, OPNsense API credential, "Test connection" buttons, household timezone. Per-user accounts/links (Keybr profile URL, etc.) live on `/admin/users`, not in Settings.

### Emergency Unblock Flow (admin-initiated, e.g. online class)
1. Admin taps **Emergency Unblock** on `/admin`.
2. Modal: choose a target — **all devices of a user** or **one device** (legacy group bypass still supported by the API) — plus duration preset (15m / 30m / 1h / 3h / 6h / 12h / Forever) or custom, and an **optional reason** (blank defaults to `Manual unblock`). **Forever** stores `manual_bypass.ends_at = NULL`: the bypass stays active until an admin ends it (or force blackout overrides it), so the scheduler never re-blocks automatically.
3. Creates a `manual_bypass` record — **separate state machine** from credit redemptions: it never debits credits, never appears in the ledger, and is unaffected by redemption expiry.
4. Sync pushes unblock rules for the targeted device(s) (editing that device's `$client` rule); on expiry it re-applies the block automatically. A Forever bypass has no expiry and is never expired by the scheduler. Creating a bypass clears the force-block on that same target only.
5. Logged on the calendar day view so admin sees why internet was open.

## 3. Automated Credit Check — watermark-delta contract

**Core rule: award the delta since last sync, never the total.** Each provider stores a watermark (`last_synced_at` + counter) per work type; every run computes `current − watermark`, awards that, then advances the watermark. Re-clicking Check My Work always awards 0 for already-counted work — this solves "hard to bucket by minute / update last credit each time."

The full server-side idempotency contract is in `spec.md` §7.4: durable provider-item identities or watermark deltas are committed with the item and ledger, repeated or concurrent runs are no-ops, and a Rejected or cancelled item is never recreated. "Today", caps, review thresholds and Calendar ranges use the household timezone, with optional backdated manual work dates (`spec.md` §7.2).

| Provider | What the checker reads | Credit math | Idempotency |
|---|---|---|---|
| **Khan Academy** | Completed exercises **per course** for each linked Khan account (course = `work_types` row, `automation_key = khan_<course>`); each account uses its own encrypted session cookies | 2 credits/exercise × new completions since that account's watermark; user daily cap shared | Per-account, per-course watermark; course A re-check never touches course B |
| **Keybr** | Practice minutes from each linked **Keybr profile URL** (`user_accounts`, multiple allowed) since that account's watermark | 1 credit/minute × delta; user daily cap shared | Per-account watermark; delta-only |
| **Lichess** | Finished non-correspondence games today for each linked **Lichess username** via the public games API | 5-minute blocks from game time; user daily cap shared with manual chess entries | Per-account watermark; leftover seconds kept for next check |

- Run record (`automation_runs`): trigger (kid button / schedule), provider, stdout/summary JSON, credits calculated, errors.
- Per `work_types.auto_approve`: true → auto-approve + ledger write; false → `PENDING` in admin queue. A `soft_review` item above its threshold is routed to `PENDING` review even when `auto_approve` is true (`spec.md` §7.2). Hard-cap limits are rejected for manual requests rather than silently clamped; automated activity above the remaining cap is recorded with 0 awarded credits.
- Failure path: session/token expired → friendly kid message + admin alert on `/admin/automation`.

## 4. Khan Academy course breakdown (seeded rows)

Same economy ceiling as before (~112/day); the broad "Khan Academy" row is replaced by three 4th-grade course rows so Raiden sees finer progress and admin can tweak per course:

| work_types row | automation_key | Rate | Daily cap | Max/day |
|---|---|---|---|---|
| Khan Academy — Fractions & Decimals | `khan_fractions` | 2 cr/exercise | 8 exercises | 16 |
| Khan Academy — Multiplication & Division | `khan_mult_div` | 2 cr/exercise | 8 exercises | 16 |
| Khan Academy — Word Problems (mixed) | `khan_word_problems` | 2 cr/exercise | 4 exercises | 8 |

Admin can add more course rows later via `/admin/rules`; the checker discovers courses from `work_types` automatically.

## 5. Schema deltas needed (vs. `spec.md` §2)
- `work_types.auto_approve BOOLEAN DEFAULT false`
- `work_types.course_key TEXT` (nullable; = `automation_key` for auto rows)
- `provider_watermarks (work_type_id, last_synced_at, last_counter)` — dedupe state
- `automation_runs` — run history for `/admin/automation`
- `manual_bypass (id, group_id, reason, starts_at, ends_at, status)` — emergency unblock state machine; `ends_at` is nullable (`NULL` = Forever)
- `credit_ledger.redemption_id` → real FK to `access_redemptions(id)`
- `user_accounts (id, user_id, provider, label, identifier, secret_encrypted, is_active, created_at, updated_at)` with `UNIQUE (user_id, provider, lower(identifier))` — multiple per-user external accounts per provider; replaces `user_links` and the old household-wide `keybr.profile_url` setting
- `provider_watermarks` primary key `(work_type_id, user_account_id)` — per-account dedupe; `work_submissions.user_account_id` records which account earned credits; `automation_runs.user_id` records which user ran the check

Schema additions implied by the work-submission and Calendar rules (`cap_mode`, separate calculated/awarded credits, durable provider-item identities, force-block history and others) are implementation follow-ups, listed with the assumptions they depend on in `spec.md` §9. They are not claimed as existing schema here.
