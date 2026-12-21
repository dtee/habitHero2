# Habit Hero — UI QA Report (browser walkthrough)

- **Date:** 2026-12-20 (evening, America/Los_Angeles) / 2026-12-21 UTC
- **App:** http://localhost:3000 (server build from current working tree)
- **Browser:** Chromium (Playwright), desktop 1280×900, mobile 390×844, timezone `America/Los_Angeles`
- **Accounts:** kid `raiden`, admin `admin`
- **Requirements used:** `specs/spec.md`, `specs/ui-flows.md`, `specs/credit-economy.md`
- **Screenshots:** `qa/screenshots/` (30 PNG files, index below)

## Summary

Core read-only pages, login/logout, admin approve/reject, whitelist add/remove and settings connectivity test work.
The biggest mismatches are: the kid's **manual submission is broken from the UI**, a **scheduled fixed block is shown as
"Internet Unlocked"**, **automation failure is reported as "No new work detected"**, and several required admin controls
(**Grant 15m Bonus, Force Blackout Now, Edit Credit & Approve, device management, rules CRUD, credit adjustment**) are
missing from the UI even where the API exists. The admin calendar uses UTC instead of the household timezone.

---

## Major findings

### U-01 — Kid manual work submission always fails from the UI
- **Spec:** `specs/ui-flows.md` §1 Earn — manual submission form "creates a `PENDING` submission"; `specs/spec.md` §3.A.2.
- **Observed:** On `/earn`, select "Math Problems", units `2`, note, click **Submit for Approval** →
  `Error: invalid or inactive work type`; `POST /api/submissions` returns HTTP 400; no pending row is created.
- **Cause:** `web/src/pages/KidEarn.tsx` (select option `value={item.name}`) sends the work-type **name** as `workTypeId`;
  `server/src/api/routes.ts` `/api/submissions` expects the UUID (`computeCredits(workTypeId, ...)`).
  `/api/me`'s `earnToday` rows do not include the `id`, so the UI has no UUID to send.
- **Evidence:** `03b-kid-earn-after-manual-submit.png`; browser console `[http 400] POST /api/submissions`.

### U-02 — A SCHEDULED fixed block is shown as "Internet Unlocked" right now
- **Spec:** `specs/ui-flows.md` §1 Home/Store steps 3–4 (redemption row `SCHEDULED` if the fixed window has not opened;
  the Home banner flips to countdown only when the pass becomes active; no stacking while `SCHEDULED`/`ACTIVE`).
- **Observed:** Redeeming **Morning Block** at ~20:05 PST (window 09:00–11:00 already passed) correctly created a
  `SCHEDULED` row for tomorrow 09:00–11:00. Home then showed
  `Internet Unlocked 🎉 — Morning Block — 881m 27s remaining`. At the same moment AdGuard's user rules included
  `||*$ctag=user_child` (blackout active, internet actually blocked).
- **Cause:** `/api/me` (`server/src/api/routes.ts` ~line 88) selects `status IN ('SCHEDULED','ACTIVE')` as `activePass`;
  `web/src/pages/KidHome.tsx` (~line 52) only checks `endsAt > now` and ignores `startsAt`.
- **Evidence:** `04c-kid-store-after-redeem.png`, `05-kid-home-after-redeem-morning-block.png`,
  `08-kid-home-morning-block-scheduled-after-bypass-expired.png`; `/api/me` returned
  `activePass.startsAt = 2026-12-21T17:00:00Z`. (Only after revoking the test pass did Home correctly show
  `Blackout Mode 🔒`, see `09-kid-home-after-cleanup.png`.)

### U-03 — Store success message and confirmation modal misstate a scheduled unlock
- **Spec:** `specs/ui-flows.md` §1 Store — confirmation modal shows cost, balance after, "unlocks at HH:MM, relocks at HH:MM";
  fixed block redemption is `SCHEDULED` if the window has not opened.
- **Observed:** After confirming Morning Block the page said
  `Internet unlocked! Morning Block — relocks at 11:00:00 AM` — no date, no "scheduled for tomorrow", says unlocked now.
  The confirmation panel before confirming said only `Unlocks at 09:00, relocks at 11:00` with no date.
- **Cause:** `web/src/pages/KidStore.tsx` `handleRedeem` message (~line 31) and confirm panel (~lines 98–100).
- **Evidence:** `04b-kid-store-confirm-morning-block.png`, `04c-kid-store-after-redeem.png`.

### U-04 — Auto-check failure is reported as "No new work detected"
- **Spec:** `specs/spec.md` §4.5 / `specs/ui-flows.md` §1 Earn — failed check must show
  "Couldn't check automatically right now — you can submit manually!" and alert the admin console.
- **Observed:** Clicking **⚡ Check My Work (Auto)** returns immediately with
  `No new work detected`, while the automation run is `FAILED` (both providers error:
  `browserType.launch: Target page, context or browser has been closed` → local chromium fallback also fails).
  Admin `/admin/automation` correctly shows `FAILED`.
- **Cause:** `web/src/pages/KidEarn.tsx` `handleAutoCheck` only checks `p.credits > 0` and ignores `res.status` and
  provider `error`/`status` fields.
- **Evidence:** `03c-kid-earn-auto-check-running.png`, `03d-kid-earn-after-auto-check.png`, `15-admin-automation.png`.

### U-05 — Admin Quick Override is missing "Grant 15m Bonus" and "Force Blackout Now"
- **Spec:** `specs/spec.md` §3.B.1 and `specs/ui-flows.md` §2 Overview — Quick Override buttons:
  Grant 15m Bonus · Force Blackout Now · Manual Bypass (1 hr).
- **Observed:** `/admin` Quick Actions only has: Emergency Unblock, Manage Rules, Whitelist, Devices,
  Automation Logs, Settings. There is no bonus control and no force-blackout control, even though the API
  `POST /api/admin/force-blackout` exists (added in the previous fix round).
- **Evidence:** `10-admin-overview.png`; control list captured: `["Calendar","Approve","Reject","Emergency Unblock","Manage Rules","Whitelist","Devices","Automation Logs","Settings"]`.

### U-06 — Approval queue lacks "Edit Credit & Approve" and reject-with-reason
- **Spec:** `specs/spec.md` §3.B.1 / `specs/ui-flows.md` §2 Overview — Approve / Edit Credit & Approve / Reject (with optional reason).
- **Observed:** Each pending row has only **Approve** and **Reject**. Reject sends the hard-coded reason
  `Rejected by admin`; there is no field to enter a reason. The API accepts `creditsOverride` for approve, but the UI
  never offers it.
- **Evidence:** `10-admin-overview.png`, `10b-admin-overview-after-reject.png`.

### U-07 — Device Groups page is read-only
- **Spec:** `specs/spec.md` §3.B.2 — create/edit device groups; assign devices (name, IP, MAC, AdGuard client ID);
  toggle block state manually; view last successful sync timestamp with AdGuard/OPNsense.
- **Observed:** `/admin/devices` only lists 3 devices (name, group, MAC/IP, Active badge). No add/edit forms, no group
  management, no block toggle, no sync timestamp.
- **Evidence:** `12-admin-devices.png`.

### U-08 — Rules page has no CRUD and no manual credit adjustment tool
- **Spec:** `specs/spec.md` §3.B.4 — CRUD for `work_types` (name, unit label, credit value, daily cap, verification mode),
  CRUD for `access_packages`, direct manual credit adjustment (bonus/deduction with mandatory reason).
- **Observed:** `/admin/rules` lists work types (with only an Auto-approve checkbox) and access packages (read-only).
  There is no create/edit/delete for either, and no bonus/deduction control (API `POST /api/admin/overrides` exists).
  Note: the Auto-approve checkbox only persists `credit_per_unit`, `daily_cap_units`, `auto_approve` server-side, so
  editing other fields is not possible even via that path.
- **Evidence:** `14-admin-rules.png`.

### U-09 — Admin calendar defaults to and groups by UTC, not the household timezone
- **Spec:** `specs/ui-flows.md` §2 Calendar — "Date strip (last 14 days + today)"; `specs/credit-economy.md` —
  household timezone is configurable, fixed blocks DST-safe.
- **Observed:** At 20:10 PST on 2026-12-20 the browser (timezone `America/Los_Angeles`) opened `/admin/calendar` with
  **12-21** selected (UTC date = tomorrow), and the day view for 12-21 contained tonight's 8:02 PM submission, the
  8:02 PM bypass and the 8:09 PM automation test-data activity. The local-today view **12-20** only contained the
  2:55 PM bypass. The 8:02 PM activity appeared under tomorrow instead of today.
- **Cause:** `web/src/pages/AdminCalendar.tsx` builds the strip and default date with `new Date().toISOString().slice(0,10)`
  (UTC); `server/src/api/routes.ts` `/api/admin/calendar` filters with `created_at::date` / `submitted_at::date`, which
  uses the DB session timezone (UTC), not `settings.timezone`.
- **Evidence:** `11-admin-calendar-default.png` (12-21 selected), `11b-admin-calendar-local-12-20.png` (12-20 selected).

### U-10 — Whitelist manager missing toggle, category grouping and "Sync to AdGuard Now"
- **Spec:** `specs/spec.md` §3.B.3 — group by category, add/remove/toggle individual domains, include a
  "Sync to AdGuard Now" button that pushes the exact rule set.
- **Observed:** `/admin/whitelist` is a flat list with a **Remove** button per domain, an Add form, and no enable/disable
  toggle, no category grouping/headers, and no Sync button. Add and Remove do trigger a sync server-side and work.
- **Evidence:** `13-admin-whitelist.png`, `13b-admin-whitelist-after-add.png`, `13c-admin-whitelist-after-remove.png`.

### U-11 — No role-based route guard in the SPA
- **Spec:** `specs/ui-flows.md` §0 Auth & Roles — kid portal vs admin console, server decides redirect by role.
- **Observed:** While logged in as `raiden`, navigating to `/admin`, `/admin/rules`, `/admin/settings` renders the admin
  console shell (e.g. "Parent Console", "AdGuard: Unreachable"); `/admin/settings` stays on `Loading...` forever because
  the 403 is only logged to the console. Conversely, admin visiting `/` sees the kid portal. Data is protected
  (APIs return 403), so this is a UI/UX + role-guard defect, not a data leak.
- **Evidence:** `18-kid-visits-admin.png`.

### U-12 — Force-blackout state is not shown to the kid (and was left ON by the previous QA script)
- **Spec:** `specs/spec.md` §1 (separate state machines / fail-safe), §3.B.1 Force Blackout Now.
- **Observed:** The previous `qa/run.sh` T10 calls `POST /api/admin/force-blackout` with `{}` (default `enabled=true`) and
  never resets it, leaving `device_groups.force_blackout = true`. With that flag on, AdGuard blocked everything while
  the kid Home still showed unlocked (because it derives the banner from pass/bypass only; `/api/me` does not return
  `force_blackout`).
- **Action taken:** Set `force_blackout=false` during this QA run to restore normal enforcement.
- **Recommendation:** reset the flag at the end of T10, expose `forceBlackout` in `/api/me`, and show it in the kid banner.

---

## Minor / cosmetic findings

| # | Finding | Spec | Evidence |
|---|---------|------|----------|
| U-13 | Fixed packages render `09:00 – 11:00 ( min)` (empty duration) because `duration_minutes` is NULL for fixed blocks | `ui-flows` §1 Store | `04-kid-store.png`, `06-kid-store-locked.png` |
| U-14 | Locked store says "Internet unlock already in progress — finish it first!" with no remaining time; cards still read "Unlock" (disabled) | `ui-flows` §1 Store 4 ("... X min left") | `06-kid-store-locked.png` |
| U-15 | Home countdown only updates on the 30 s `/api/me` poll, so seconds jump in 30 s steps — not a live countdown | `spec.md` §3.A.1, `ui-flows` §1 Home | `02-kid-home.png` |
| U-16 | Home is missing the progress bar toward the favourite redemption package; Quick Actions has no direct "Submit Work Manually" button (only inside `/earn`) | `spec.md` §3.A.1 | `02-kid-home.png` |
| U-17 | `Earn Today` shows `Math Problems 25 / 20 problems used` (pending + approved exceed cap; not clamped for display) | `ui-flows` §1 Home strip example | `02-kid-home.png`, `03-kid-earn.png` |
| U-18 | History has no dates on ledger rows and no automated-verification proofs section; quantities formatted `5.00 units` | `spec.md` §3.A.4 | `07-kid-history.png` |
| U-19 | Admin overview lists a `SCHEDULED` pass as "Active passes: Morning Block until 11:00:00 AM" with no date | `spec.md` §3.B.1, `ui-flows` §2 | `10-admin-overview.png` |
| U-20 | Calendar shows submissions only as aggregate counts and never lists admin credit overrides (bonuses/deductions) on the day | `ui-flows` §2 Calendar | `11-admin-calendar-default.png` |
| U-21 | `/admin/whitelist` overflows horizontally on a 390 px phone screen (scrollWidth 463 px) — admin console should be phone-friendly | `spec.md` §6 (mobile-friendly) | measured at 390×844 |
| U-22 | Settings shows `••••••••` as the editable input value for set secrets (risk of saving bullet characters if edited carelessly); OPNsense username/password are empty → `Test Connections` reports `OPNsense: FAIL` | `ui-flows` §2 Settings | `16-admin-settings.png`, `16b-admin-settings-test.png` |
| U-23 | Automation log truncates provider errors to 80 chars and has no explicit auth/cookie-expiry alert | `spec.md` §4.5, §3.B.5 | `15-admin-automation.png` |
| U-24 | Auto-check button swaps to a single combined "Checking Keybr... Checking Khan Academy..." label instead of per-provider status, and the run finishes so fast the spinner is not seen | `ui-flows` §1 Earn | `03c-kid-earn-auto-check-running.png` (identical to `03d`) |

---

## Environment / configuration observations (not code bugs)

- **OPNsense** credentials (`opnsense.username` / `opnsense.password`) are empty in Settings, so
  `Test Connections` → `AdGuard: OK · OPNsense: FAIL` and the Overview shows OPNsense "Unreachable". Config gap only.
- **Automation** providers fail because the configured Browserless WSS returns 404 (`browserlessio.home.toptee.win`) and
  the local Chromium fallback lacks system libraries in the server runtime; every run is `FAILED` with
  `browserType.launch: Target page, context or browser has been closed`. Environment gap; the UI bug in U-04 is that this
  failure is not surfaced to the kid.
- For this QA session Chromium screenshots were captured by extracting the missing X/font libraries locally under
  `/tmp/hh-chromium-libs` (Playwright's bundled Chromium, no system package changes).

## Test data created / cleaned up

| Action | Result |
|--------|--------|
| Kid manual submit (Math Problems 2) via UI | failed (400), no row created |
| Kid auto-check via UI | created FAILED automation run(s) |
| Kid redeemed **Morning Block** (90 cr) → SCHEDULED for 2026-12-21 09:00–11:00 PST | verified bug, then status set to `REVOKED` and +90 refunded via admin override (`QA cleanup: refund revoked test redemption`) |
| Admin rejected a test Chess submission (5 units, 5 cr) created via API for reject-flow testing | REJECTED |
| Admin approved the pending Math Problems submission (20 units → 15 cr) left by the previous QA run | APPROVED (+15) |
| Admin whitelist add `example.org` → remove | added then removed, AdGuard synced |
| Leftover `force_blackout=true` from previous QA T10 | reset to `false` |
| **End state** | Raiden balance **200**, no active/scheduled passes, no active bypasses, AdGuard catch-all block active (normal blackout) |

## What worked as specified (spot-check)

- Login page, wrong-password error `invalid credentials`, role-based redirect after login (`/` for kid, `/admin` for admin).
- Kid Home (when no pass/bypass): Blackout Mode banner, balance, lifetime earned/spent, Earn Today list, navigation.
- Kid Store: balance, package list with costs, "Not enough" for unaffordable packages, confirm panel, no-stacking guard.
- Kid History: submissions with PENDING/APPROVED/REJECTED badges, redemption list, ledger.
- Admin Overview: AdGuard/OPNsense status, pending list, Approve and Reject work, Emergency Unblock modal (15/30/60 min, required reason).
- Admin Calendar: 14-day strip and day detail render; date filter works (apart from the UTC issue U-09).
- Admin Whitelist: add and remove both sync to AdGuard (verified rule set changed).
- Admin Settings: secret values not exposed, Test Connections returns real results.
- All kid pages fit 390 px width (no horizontal overflow).

## Screenshot index (`qa/screenshots/`)

| File | What it shows |
|------|---------------|
| `01-login.png`, `01b-login-wrong-password.png` | Login page; wrong-password error |
| `02-kid-home.png`, `02b-kid-home-mobile.png` | Kid Home (state at capture time) |
| `03-kid-earn.png`, `03b-kid-earn-mobile.png` | Earn page / catalog / form |
| `03b-kid-earn-after-manual-submit.png` | Manual submit → `Error: invalid or inactive work type` (U-01) |
| `03c-kid-earn-auto-check-running.png`, `03d-kid-earn-after-auto-check.png` | Auto-check shows `No new work detected` on FAILED run (U-04) |
| `04-kid-store.png`, `04b-kid-store-confirm-morning-block.png`, `04c-kid-store-after-redeem.png` | Store, confirmation, "Internet unlocked! ... relocks at 11:00:00 AM" (U-03, U-13) |
| `05-kid-home-after-redeem-morning-block.png` | Home shows "Internet Unlocked" for a pass scheduled for tomorrow (U-02) |
| `06-kid-store-locked.png` | Store locked while SCHEDULED pass exists (U-14) |
| `07-kid-history.png` | Kid History |
| `08-kid-home-morning-block-scheduled-after-bypass-expired.png` | After bypass expiry: AdGuard blocks, Home still says unlocked (U-02) |
| `09-kid-home-after-cleanup.png`, `09b-kid-store-after-cleanup.png` | Restored state: Blackout Mode, balance 200 |
| `10-admin-overview.png`, `10b-admin-overview-after-reject.png`, `10c-admin-overview-after-approve.png` | Admin overview, reject, approve (U-05, U-06, U-19) |
| `11-admin-calendar-default.png`, `11b-admin-calendar-local-12-20.png` | Calendar default selects 12-21 at 20:10 PST; 12-20 view (U-09) |
| `12-admin-devices.png` | Read-only devices page (U-07) |
| `13-admin-whitelist.png`, `13b-admin-whitelist-after-add.png`, `13c-admin-whitelist-after-remove.png` | Whitelist manager (U-10) |
| `14-admin-rules.png` | Rules page, no CRUD (U-08) |
| `15-admin-automation.png` | Automation logs, FAILED runs |
| `16-admin-settings.png`, `16b-admin-settings-test.png` | Settings and Test Connections result (U-22) |
| `17-admin-bypass-modal.png` | Emergency Unblock modal |
| `18-kid-visits-admin.png` | Kid logged in, opening `/admin` gets admin console shell (U-11) |
