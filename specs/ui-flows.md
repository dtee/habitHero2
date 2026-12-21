# Habit Hero — UI Flows v1 (Admin + Raiden)

Companion to `credit-economy.md`. All numbers below reference the seeded defaults there.

## 0. Auth & Roles
- Single login page `/login` (username + password). Server decides redirect by role: `KID` → `/` (Raiden portal), `ADMIN` → `/admin` (console). No signup UI; admin creates kid accounts.
- Session-based auth; kid portal is mobile/tablet-first, admin console is phone-friendly.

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
- **Auto-Check button** → runs the checker (see §3), shows per-provider spinner (`Checking Keybr… Checking Khan Academy…`), then result cards: `+12 credits (Khan Fractions)`, `+8 credits (Keybr)` or friendly failure ("Couldn't check automatically — submit manually?").

### Redeem / Unlock (`/store`) — Raiden-initiated unlock flow
1. Store lists all packages from `access_packages` with exact credit cost, "fits your balance ✓/✗", and exact unlock→relock times.
2. Raiden taps a card → confirmation modal shows: cost, balance after, **unlocks at HH:MM, relocks at HH:MM**.
3. Confirm → ledger debit + redemption row `ACTIVE` (or `SCHEDULED` if fixed window hasn't opened) → scheduler/AdGuard sync applies rules → Home banner flips to countdown.
4. If a pass is already SCHEDULED/ACTIVE: store cards are disabled with "Internet unlock in progress — X min left". No stacking (per economy rules).
5. Redemption never extends past `window_end` for fixed blocks; unused minutes are not refunded.

### History (`/history`)
- Timeline: earned credits (Pending/Approved/Rejected badges), auto-check proofs, past redemptions.

## 2. Admin Flow (Parent Console)

### Overview (`/admin`)
- **Approval Queue**: pending submissions (manual + flagged auto) with one-click **Approve / Edit Credit & Approve / Reject (reason)**. Auto-approved work types skip this queue.
- **Network Status**: AdGuard sync state, OPNsense connectivity, active unlock timers, last sync timestamp.
- **Quick Override**: Grant 15m Bonus · Force Blackout Now · Emergency Unblock (see below).

### Day-Over-Day Calendar (`/admin/calendar`)
- Date strip (last 14 days + today); click a day → detail panel:
  - Credits earned, broken down by work type (incl. per-Khan-course rows).
  - Submissions that day: approved / rejected / still pending.
  - Redemptions used (package, time window, credits spent).
  - Emergency unblocks and admin overrides applied.
- This is the "how has he been doing" view — no charts needed for MVP, just the day cards.

### Devices (`/admin/devices`) · Whitelist (`/admin/whitelist`) · Rules (`/admin/rules`) · Automation Logs (`/admin/automation`) · Settings (`/admin/settings`)
- As specified in `spec.md` §3.B, plus **Settings**: AdGuard Home base URL + API credential, OPNsense API credential, "Test connection" buttons, household timezone.

### Emergency Unblock Flow (admin-initiated, e.g. online class)
1. Admin taps **Emergency Unblock** on `/admin`.
2. Modal: duration preset (15m / 30m / 1h) or custom, **reason required**, device-group scope.
3. Creates a `manual_bypass` record — **separate state machine** from credit redemptions: it never debits credits, never appears in the ledger, and is unaffected by redemption expiry.
4. Sync pushes unblock rules for the scoped group; on expiry it re-applies the block automatically.
5. Logged on the calendar day view so admin sees why internet was open.

## 3. Automated Credit Check — watermark-delta contract

**Core rule: award the delta since last sync, never the total.** Each provider stores a watermark (`last_synced_at` + counter) per work type; every run computes `current − watermark`, awards that, then advances the watermark. Re-clicking Check My Work always awards 0 for already-counted work — this solves "hard to bucket by minute / update last credit each time."

| Provider | What the checker reads | Credit math | Idempotency |
|---|---|---|---|
| **Khan Academy** | Completed exercises **per course** (course = `work_types` row, `automation_key = khan_<course>`) | 2 credits/exercise × new completions since watermark | Per-course watermark; course A re-check never touches course B |
| **Keybr** | Practice minutes logged since watermark (fall back to lesson count if minutes unavailable) | 1 credit/minute × delta | Single watermark; delta-only |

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
- `manual_bypass (id, group_id, reason, starts_at, ends_at, status)` — emergency unblock state machine
- `credit_ledger.redemption_id` → real FK to `access_redemptions(id)`