# Habit Hero — UI Flows v1 (Admin + Raiden)

Companion to `credit-economy.md`. All numbers below reference the seeded defaults there.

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
- Quick actions: **Check My Work (Auto)** · Submit Work · **Redeem Credits**.

### Earn (`/earn`)
- Catalog cards sorted by credits-per-unit ("Top Earner" badge), each showing today's used/cap and remaining credits.
- Manual submission form: work type, units/minutes, optional note → creates `PENDING` submission.
- **Auto-Check button** → runs the checker (see §3) over every active linked account of the signed-in user from `/admin/users` (Keybr profiles, Khan Academy accounts, Lichess usernames), shows a generic checking state, then one result line per account: credits earned, "No new work detected", or that account's friendly error (for example an expired Khan session). If the user has no linked accounts, the UI says to ask a parent to add one.

### Redeem / Unlock (`/store`) — Raiden-initiated unlock flow
1. Store lists all packages from `access_packages` with exact credit cost, "fits your balance ✓/✗", and exact unlock→relock times.
2. Raiden taps a card → confirmation modal shows: cost, balance after, **unlocks at HH:MM, relocks at HH:MM**.
3. Confirm → ledger debit + redemption row `ACTIVE` (or `SCHEDULED` if fixed window hasn't opened) → scheduler/AdGuard sync applies rules → Home banner flips to countdown.
4. If a pass is already SCHEDULED/ACTIVE: store cards are disabled with "Internet unlock in progress — X min left". No stacking (per economy rules).
5. Redemption never extends past `window_end` for fixed blocks; unused minutes are not refunded.

### History (`/history`)
- Timeline: earned credits (Pending/Approved/Rejected badges), auto-check proofs, past redemptions.

## 2. Admin Flow (Parent Console)

### Console navigation (all `/admin/*` pages)
- Every admin page shares one layout: a **left sidebar** on desktop listing all pages (Overview, Calendar, Devices, Whitelist, Rules, Automation Logs, Users & Links, Settings) with the current page highlighted, plus a **Log out** button at the bottom.
- On phones the sidebar collapses to a **Menu** button at the top; tapping it opens the same list as a dropdown, and it closes automatically after a page is chosen.
- A **breadcrumb** (`Admin › <current page>`) sits above each page, with `Admin` linking back to the Overview.
- Navigation is one click from any page — no browser back button needed to move between pages.

### Overview (`/admin`)
- **Approval Queue**: pending submissions (manual + flagged auto) with one-click **Approve / Edit Credit & Approve / Reject (reason)**. Auto-approved work types skip this queue.
- **Enforcement Status card** (top of page): a single glance answers "are we in blackout mode right now?"
  - Headline line, green when unlocked and red when blocked:
    - `BLOCKED MODE — raiden devices blacked out` (or `… — no device groups configured`) when every group is blocked.
    - `UNLOCKED — raiden devices have internet` when at least one group has a live pass or bypass.
  - One row per device group: group name, state chip (`Blocked` / `Unlocked by pass` / `Unlocked by emergency bypass`), and the reason (`force_blackout override` / `no active pass or bypass` / `Morning Block until 11:00` / `Emergency: online class until 21:45`).
  - Sync footer: `Rules last pushed <time> ✓` or `Rules NOT pushed (<error>) — last push failed, AdGuard may be stale`.
  - `Refresh` button re-pulls the status without reloading the page.
  - This card is backed by `GET /api/admin/network-status`, which computes the desired rules from the DB (same function the sync pushes to AdGuard) **and** compares them with the rules AdGuard actually has right now.
- **Network Status card**: AdGuard connectivity (`Connected`/`Unreachable`), OPNsense connectivity, active passes and emergency bypasses with their end times, last sync timestamp.
- **Quick Override**: Grant 15m Bonus · Force Blackout Now · Emergency Unblock (see below).

### Day-Over-Day Calendar (`/admin/calendar`)
- Date strip (last 14 days + today); click a day → detail panel:
  - Credits earned, broken down by work type (incl. per-Khan-course rows).
  - Submissions that day: approved / rejected / still pending.
  - Redemptions used (package, time window, credits spent).
  - Emergency unblocks and admin overrides applied.
- This is the "how has he been doing" view — no charts needed for MVP, just the day cards.

### Users & Linked Accounts (`/admin/users`)
- Lists every user (admin + user) with username/email, display name, role, and last login.
- Per user: cards for all linked accounts (`provider`, optional `label`, identifier/URL, active/inactive, whether a session secret is saved, last updated), plus **Add account**, **Edit**, **Cancel**, and **Remove** actions keyed by account id.
- Multiple accounts per provider are allowed (for example two Keybr profiles or two Khan Academy accounts). Duplicate `(user, provider, identifier)` entries are rejected with 409.
- Add: pick or type a provider slug (suggestions: `keybr`, `khan_academy`, `lichess`), optional label, identifier (Keybr/Khan profile URL or Lichess/Khan username), and for Khan Academy a write-only session-cookie JSON field → `POST /api/admin/users/:id/accounts`.
- Edit: `PATCH /api/admin/users/:id/accounts/:accountId`; leaving the Khan cookie field blank keeps the saved session. Remove: `DELETE /api/admin/users/:id/accounts/:accountId`.
- Each account feeds "Check My Work (Auto)"; removing or deactivating one stops it from being checked without affecting the other accounts.
- Account changes are written to `audit_logs` (`USER_ACCOUNT_CREATED` / `USER_ACCOUNT_UPDATED` / `USER_ACCOUNT_DELETED`) without secret values.

### Devices (`/admin/devices`) · Whitelist (`/admin/whitelist`) · Rules (`/admin/rules`) · Automation Logs (`/admin/automation`) · Settings (`/admin/settings`)
- As specified in `spec.md` §3.B, plus **Settings**: AdGuard Home base URL + API credential, OPNsense API credential, "Test connection" buttons, household timezone. Per-user accounts/links (Keybr profile URL, etc.) live on `/admin/users`, not in Settings.

### Emergency Unblock Flow (admin-initiated, e.g. online class)
1. Admin taps **Emergency Unblock** on `/admin`.
2. Modal: duration preset (15m / 30m / 1h / 3h / 6h / 12h / Forever) or custom, **reason required**, device-group scope. **Forever** stores `manual_bypass.ends_at = NULL`: the bypass stays active until an admin ends it (or force blackout overrides it), so the scheduler never re-blocks automatically.
3. Creates a `manual_bypass` record — **separate state machine** from credit redemptions: it never debits credits, never appears in the ledger, and is unaffected by redemption expiry.
4. Sync pushes unblock rules for the scoped group; on expiry it re-applies the block automatically. A Forever bypass has no expiry and is never expired by the scheduler.
5. Logged on the calendar day view so admin sees why internet was open.

## 3. Automated Credit Check — watermark-delta contract

**Core rule: award the delta since last sync, never the total.** Each provider stores a watermark (`last_synced_at` + counter) per work type; every run computes `current − watermark`, awards that, then advances the watermark. Re-clicking Check My Work always awards 0 for already-counted work — this solves "hard to bucket by minute / update last credit each time."

| Provider | What the checker reads | Credit math | Idempotency |
|---|---|---|---|
| **Khan Academy** | Completed exercises **per course** for each linked Khan account (course = `work_types` row, `automation_key = khan_<course>`); each account uses its own encrypted session cookies | 2 credits/exercise × new completions since that account's watermark; user daily cap shared | Per-account, per-course watermark; course A re-check never touches course B |
| **Keybr** | Practice minutes from each linked **Keybr profile URL** (`user_accounts`, multiple allowed) since that account's watermark | 1 credit/minute × delta; user daily cap shared | Per-account watermark; delta-only |
| **Lichess** | Finished non-correspondence games today for each linked **Lichess username** via the public games API | 5-minute blocks from game time; user daily cap shared with manual chess entries | Per-account watermark; leftover seconds kept for next check |

- Run record (`automation_runs`): trigger (kid button / schedule), provider, stdout/summary JSON, credits calculated, errors.
- Per `work_types.auto_approve`: true → auto-approve + ledger write; false → `PENDING` in admin queue.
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
