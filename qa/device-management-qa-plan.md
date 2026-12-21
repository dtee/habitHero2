# Habit Hero — Device Management & AdGuard QA Plan

- **Date:** 2026-12-21 (America/Los_Angeles)
- **Feature spec:** `specs/device-management.md`
- **Environment:** dev server `http://10.22.33.31:3000` (rebuilt from working tree), PostgreSQL `habithero_dev` (migration `004-device-sync.sql` applied), AdGuard Home `10.22.33.2` (`v1.0.2`), OPNsense `10.22.33.1`
- **Target device:** `root@10.22.33.7` (`deb1`, Debian 13, MAC `bc:24:11:b5:be:2f`, existing manual AdGuard client `deb1`)
- **Test account:** Pocket ID user `testone` (`davidkmo+test1@gmail.com`), logged in with the one-time login code from `https://id.toptee.win/lc/zmwbrf9iDJR4yBSf`

## Cases and current status

| ID | Case | Result |
| --- | --- | --- |
| QA-01 | Migration `004-device-sync.sql` applies cleanly; existing devices receive unique `hh-` client names; build and unit tests pass. | PASS — migration applied; build passes; `npm test` 96 pass |
| QA-02 | Admin can add/edit/delete a device and configure its internal IP/MAC; Habit Hero creates/updates/deletes the matching `hh-` AdGuard client and pushes `$client=` rules. | PASS using a temporary fake device (see cleanup); fixed a `/32` IP serialization bug found during this test |
| QA-03 | Device rename updates the managed AdGuard client and rules in place (no duplicate IP/MAC error). | PASS — fake device renamed; old client name and rules removed, new client and rules created |
| QA-04 | OPNsense ARP lookup resolves a device MAC for an internal IP. | PARTIAL — ARP API works and returns entries; `10.22.33.7` is not present in OPNsense ARP, so no MAC was resolved for the target device |
| QA-05 | Multiple AdGuard clients may share one IP/MAC (assumption used by the design). | FAIL (AdGuard constraint) — live AdGuard `v1.0.2` rejects another client using the same IP or MAC (`400 adding client: another client "deb1" uses the same IP "10.22.33.7"`). Resolution implemented: Habit Hero now adopts an overlapping legacy client by renaming it in place (verified: `rtee-hp` → `hh-hp-omni14`, `deb1` → `hh-one-tester-device`) |
| QA-06 | Per-device Block / Clear block / Unblock updates the `$client=` catch-all rule and network status. | PASS with temporary fake device |
| QA-07 | Per-user Block all / Unblock all updates every owned device; force-block wins over bypass; unblocking clears the same target's force-block. | PASS with temporary fake device owned by user `rtee` |
| QA-08 | Device Check reports AdGuard client/rule drift, OPNsense status, and conflicts without mutating state. | PASS — before adoption, overlapping legacy clients were reported as client `drift` (no hard conflict); unrelated manual clients remained untouched |
| QA-09 | Login from `10.22.33.7` via Pocket ID login code registers the device under the test user, records the sighting/MAC, creates the AdGuard client, and applies rules. | PASS — after `testone` was added to Pocket ID group `user`, login succeeded, created Habit Hero user `testone` (`One Tester`), recorded internal sighting `10.22.33.7`, created device `One Tester device` (`hh-one-tester-device`), and repeated login incremented `seen_count` to 2 without duplicating the device. After legacy-client adoption, `hh-one-tester-device` exists in AdGuard with MAC `bc:24:11:b5:be:2f` + IP `10.22.33.7` (MAC backfilled from legacy `deb1`) and rules are in sync |
| QA-10 | External IP login is recorded per user and never queried in OPNsense/AdGuard. | NOT RUN live; unit classification tests pass |
| QA-11 | Admin Devices and Overview UI (Check/Sync, device/user block controls, external IP display). | NOT RUN live; page builds pass |
| QA-12 | **Sync MAC from OPNsense** pulls ARP + DHCP lease/static mappings into devices (MAC→IP preferred, IP→MAC fallback), reports conflicts, and re-syncs AdGuard. | PASS — live endpoint returned `updated: 1, unchanged: 4`; `Raiden Lenovo Go` MAC updated from `44:67:52:03:df:8b` to OPNsense static-lease MAC `a8:3b:76:0d:ff:d7` and its AdGuard client was updated; `Raiden iPad` uses static lease IP `10.22.33.141` over ARP `.254`; no conflicts |
| QA-13 | **Sync IP to OPNsense** updates OPNsense static lease table with each device's preferred IP. | BLOCKED — live OPNsense 25.1 runs ISC DHCPv4; its REST API exposes only `searchLease`, `delLease`, and service control. Static mappings are legacy config with no add/update API. Kea DHCPv4 (which has reservation APIs) is disabled and has no reservations |
| QA-14 | **Sync State from AdGuard** reads AdGuard Filter rules and updates each device's stored Blocked/Unlocked state and sync time. | PASS — migration `005-device-adguard-state.sql` applied; live endpoint returned `updated: 5, blocked: 3, unlocked: 2`; stored states match AdGuard rules (`HP-Omni14`, `One Tester device`, `Raiden Lenovo Go` blocked; `Raiden Chromebook`, `Raiden iPad` unlocked) |

## Findings

### F-01 — IPv4 addresses were serialized as `x.x.x.x/32` (fixed)
- **Where:** SQL queries using `ip_address::text`.
- **Impact:** `normalizeIp()` rejected `10.22.33.7/32`, so IP-only devices produced no AdGuard client ID and OPNsense IP matching missed. Fixed by selecting `host(ip_address)` everywhere; rebuilt server and retested.
- **Status:** Fixed; unit/build pass.

### F-02 — AdGuard v1.0.2 does not allow duplicate IP/MAC across clients (resolved by takeover)
- **Observed:** `POST /control/clients/add` returns `400 adding client: another client "deb1" uses the same IP "10.22.33.7"`; a MAC-only probe is also rejected (`uses the same MAC`).
- **Impact:** Habit Hero cannot create `hh-deb1` while the manual client `deb1` keeps `10.22.33.7`. The same will happen when devices for `rtee-hp` (`10.22.33.143`) and `rtee-tablet` (`10.22.33.141`) are registered.
- **Resolution:** User approved takeover. Sync now adopts any live client (managed orphan or legacy manual) that shares an IP/MAC with a desired device by updating it in place to `hh-...`, clearing tags, and setting `use_global_settings = true`. Verified live: `rtee-hp` → `hh-hp-omni14`, `deb1` → `hh-one-tester-device`; unrelated `rtee-tablet` and `wtr-max` were untouched.

### F-03 — Target device MAC is absent from OPNsense ARP (resolved for registered devices via takeover/adoption)
- **Observed:** `GET /api/diagnostics/interface/getArp` succeeds and returns 50 entries, but no entry for `10.22.33.7` / `bc:24:11:b5:be:2f`, even after traffic to the gateway. The MAC is present in the existing AdGuard client `deb1`.
- **Impact:** Login/admin creation for `10.22.33.7` creates an IP-only device from OPNsense; after takeover, the missing MAC was backfilled from legacy client `deb1` (`bc:24:11:b5:be:2f`).

### F-04 — Puppeteer/Chrome dependency for local QA browser
- Not a product defect. Local Chromium needed extracted libraries and fontconfig to run; no application change required. Browser was only needed to redeem the Pocket ID login code; backend QA used the existing dev session and HTTP.

### F-05 — Existing manual AdGuard clients are no longer matched by rules (resolved for adopted devices)
- **Observed:** After the rule rewrite, AdGuard user rules contain only `$client=hh-...` rules. Manual clients `deb1`, `rtee-hp`, `rtee-tablet` have no matching rules unless they are imported/adopted by Habit Hero.
- **Resolution:** Clients that correspond to Habit Hero devices are adopted and receive `$client=` rules. Unregistered legacy clients (`rtee-tablet`, `wtr-max`) remain outside HH enforcement until registered in Habit Hero.

### F-06 — OPNsense ISC DHCPv4 has no API for static lease updates (open blocker for Sync IP)

- **Observed:** OPNsense 25.1 runs `ISC DHCPv4` (`/api/dhcpv4/service/status` = running). Its API documentation/source (`os-isc-dhcp` `LeasesController`) exposes only `searchLease`, `delLease`, and service actions. Static mappings are edited in legacy config UI, not an API. Kea DHCPv4 is installed but disabled with zero reservations/subnets.
- **Impact:** A **Sync IP to OPNsense** button cannot add/update static leases on the current OPNsense setup through a supported API.
- **Options:** (a) migrate/enable Kea DHCPv4 in OPNsense and implement Sync IP against Kea reservation endpoints; (b) provide another supported config mechanism (e.g., OPNsense SSH/config access) — not recommended; (c) keep Syncing IP manual for now.

## Test account login result

- The one-time code redirected to Pocket ID and signed in as user `testone`.
- Initially `GET https://id.toptee.win/api/users/me` returned `userGroups: []`, so Habit Hero returned `403 Access denied` at `/auth/callback`. Pocket ID's normal "user" role (`isAdmin: false`) is not the same as the `user` group.
- After the user added `testone` to Pocket ID group `user`, the API returned the group (`name: "user"`, `friendlyName: "User"`) and a fresh OIDC login from `10.22.33.7` succeeded. Habit Hero provisioned `testone` with role `user` and created the device/sighting.

## Artifacts and environment changes

- Applied `server/src/db/migrations/004-device-sync.sql` to `habithero_dev` after taking a backup at `/tmp/habithero-pre-004.sql`.
- Rebuilt `server/dist` and `web/dist`; restarted the local dev server.
- AdGuard rules were rewritten by the scheduler/QA to per-device `$client=` rules. Managed client `hh-raiden-lenovo-go-2ab24931` was created for the existing seeded Lenovo device.
- Temporary QA devices (`HH QA Temp Device`, `HH QA Fake Device`/renamed) and all `QA %` bypasses were deleted; user `rtee` force-blackout flags reset.
- Temporary `/etc/hosts` mapping used on `10.22.33.7` for Pocket ID DNS was removed after login testing.
- Test user `testone` and device `One Tester device` were intentionally left in Habit Hero as the E2E result.

## Next steps

1. Register remaining legacy devices (`rtee-tablet`, `wtr-max`) in Habit Hero if they should be managed; they remain untouched until then.
2. Run the admin Devices/Overview UI checks (QA-11) and finalize this plan.
3. Decide how to implement QA-13 (Sync IP to OPNsense) given the ISC DHCPv4 API limitation.
