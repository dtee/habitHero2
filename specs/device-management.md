# Habit Hero — Device Management, AdGuard Clients & Enforcement (v1.0)

This document specifies how Habit Hero stores devices, discovers them from logins,
queries OPNsense for MAC addresses, configures AdGuard Home clients, and generates
per-device block/unblock rules. It is the source of truth for the changes in
migration `004-device-sync.sql` and the related server/web code.

## 1. Goals

- Habit Hero is the source of truth for household devices: owner, name, group,
  internal IP, external IP sightings, and MAC address.
- Habit Hero creates and maintains one AdGuard Home persistent client per managed
  device, named `hh-<device-name>` (sanitized and made unique).
- Each AdGuard client is associated with the device's internal IP and MAC address.
  AdGuard Home rejects duplicate client IP/MAC, so Habit Hero targets each
  client by its client name and adopts an overlapping legacy client in place.
- All Habit Hero block/unblock rules are per-device custom rules targeting
  `$client=<client-name>`. The previous group `$ctag` rules are retired.
- Admins can block/unblock one device, block/unblock all devices of a user, and
  configure a device IP manually.
- Admins can check Habit Hero against OPNsense and AdGuard, and sync the managed
  AdGuard clients and rules.

## 2. Terminology and identity

- **Device**: a row in `devices`. A device may have an owner (`user_id`), a device
  group (`group_id`), a MAC address, one current internal IP (`ip_address`), and a
  deterministic AdGuard client name (`adguard_client_name`).
- **Owner**: the Habit Hero user who registered the device from a login, or the
  user an admin assigned it to. Devices may be unowned (legacy or admin-created
  without an owner).
- **Internal LAN IP**: an IPv4 address in `10.0.0.0/8`, `172.16.0.0/12`, or
  `192.168.0.0/16`. Only internal LAN IPs can be stored as a device IP, looked up
  in OPNsense, or sent to AdGuard.
- **Loopback IP**: `127.0.0.0/8` or `::1`. Recorded as an internal sighting, but
  it identifies the server/proxy, not a physical device. It never creates a
  device, triggers an OPNsense lookup, or becomes an AdGuard client.
- **External IP**: any other valid IP address. Recorded per user as a sighting,
  never looked up in OPNsense, never attached to a device, and never sent to
  AdGuard.
- **Managed AdGuard client**: a persistent AdGuard client whose name starts with
  the reserved prefix `hh-`. Habit Hero creates, updates, and deletes `hh-`
  clients. A legacy manual client that shares an IP or MAC with a registered
  Habit Hero device is adopted in place (renamed to the device's `hh-...` name,
  identifiers updated, `use_global_settings = true`, tags cleared) because
  AdGuard rejects duplicate IP/MAC across clients. Unrelated manual clients and
  AdGuard auto-clients are never modified.
- **Device group**: a row in `device_groups`. Still owns the blackout whitelist
  and an optional group-level force blackout/bypass. The legacy
  `adguard_ctag` column is retained for compatibility but is not used by the new
  rule generator.

## 3. Data model (migration `004-device-sync.sql`)

### 3.1 `devices`

Add:

- `user_id UUID REFERENCES users(id) ON DELETE SET NULL` — owner; nullable for
  legacy/unassigned devices.
- `adguard_client_name TEXT` — unique, non-null after backfill; generated as
  `hh-<slug>` from the device name (ASCII lowercase, digits, hyphens). A numeric
  suffix is appended when the base name is already taken.
- `force_blackout BOOLEAN NOT NULL DEFAULT false` — per-device block override.
- `adguard_state TEXT CHECK (adguard_state IN ('blocked','unlocked'))` — last
  state read from AdGuard's live Filter rules by **Sync State from AdGuard**.
- `adguard_state_synced_at TIMESTAMPTZ` — when that state was last synced.
- `last_seen_at TIMESTAMPTZ` — last successful login sighting.
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`.

Drop the legacy `adguard_client_id` column (never used by the new sync; client
identity is `adguard_client_name`).

Backfill existing devices with unique client names:
`hh-<sluggified name>-<first 4 hex chars of id>`. If exactly one non-admin user
exists, assign unowned legacy devices to that user; otherwise leave them
unowned.

### 3.2 `users`

Add `force_blackout BOOLEAN NOT NULL DEFAULT false` — blocks all devices owned by
the user.

### 3.3 `device_sightings`

One row per `(user_id, ip_address)`:

```
id             UUID PRIMARY KEY DEFAULT gen_random_uuid()
user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
ip_address     INET NOT NULL
ip_scope       TEXT NOT NULL CHECK (ip_scope IN ('internal','external'))
is_loopback    BOOLEAN NOT NULL DEFAULT false
mac_address    TEXT
device_id      UUID REFERENCES devices(id) ON DELETE SET NULL
source         TEXT NOT NULL CHECK (source IN ('LOGIN','ADMIN'))
first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now()
seen_count     INTEGER NOT NULL DEFAULT 1
UNIQUE (user_id, ip_address)
```

### 3.4 `manual_bypass` scopes

- Make `group_id` nullable.
- Add `user_id UUID REFERENCES users(id) ON DELETE CASCADE` (target user, all their
  devices).
- Add `device_id UUID REFERENCES devices(id) ON DELETE CASCADE` (target device).
- Add a check constraint requiring exactly one of `group_id`, `user_id`, or
  `device_id` to be non-null. Existing rows keep `group_id` (legacy group scope).
- `requested_by` remains the admin who performed the action.

## 4. Login capture and device discovery

On every successful OIDC login (`/auth/callback`), after the user is provisioned:

1. Resolve the client IP from Express `req.ip` using the existing
   `trust proxy = 1` configuration. Normalize IPv4-mapped IPv6 addresses
   (`::ffff:10.0.0.5` becomes `10.0.0.5`). Ignore missing/invalid addresses.
2. Classify using the rules in §2.
3. Upsert a `device_sightings` row for `(user, ip)`: set `last_seen_at`, increment
   `seen_count`, and update the stored MAC/device when known.
4. Capture must never cause the login to fail or wait on OPNsense/AdGuard. The
   sighting write is short and awaited with errors caught; network lookups and
   AdGuard sync run in the background.
5. External and loopback sightings stop here.
6. For an internal LAN IP seen for the **first time** for that user, run discovery:
   - Query OPNsense `GET /api/diagnostics/interface/getArp` with Basic auth,
     timeout, and `maxRedirects: 0`. The API key needs the **Diagnostics: ARP
     Table** privilege.
   - Parse the array of `{ ip, mac, hostname, expired, ... }`; ignore entries with
     `expired === true`, match the exact IP, and normalize MAC to lowercase
     colon-separated form.
   - Match an existing device:
     1. globally by MAC;
     2. else the user's device with that internal IP;
     3. else an unowned device with that internal IP.
   - If the matched device is unowned, claim it for the user. If it belongs to
     another user, never reassign it; record the sighting and report the shared
     device conflict in checks. Never create a duplicate MAC.
   - If no device matches, create one for the user with the internal IP, MAC if
     found, generated display name (OPNsense hostname or `<displayName> device`),
     and a unique `hh-` client name. It joins the user's existing device group, or
     the first group when none exists.
   - If OPNsense is unavailable or has no entry, still create/update an IP-only
     device with `mac_address = NULL`; a later check/sync may fill the MAC.
   - Device upserts must be transaction-safe/idempotent so concurrent logins do
     not create duplicates.
   - After a device is created or changed, trigger a non-forced AdGuard device
     sync (clients + rules).

## 5. AdGuard clients

Extend `AdGuardClient` with persistent-client operations under `/control/clients`
(list, add, update, delete). Each managed device produces this persistent client:

- `name`: the device's `adguard_client_name`.
- `ids`: `[mac_address, ip_address]`, dropping nulls and deduplicating. MACs are
  lowercase colon-separated. AdGuard rejects duplicate IP/MAC across clients, so
  an overlapping existing client is adopted instead of duplicated.
- `tags`: empty (rules target the client name; stale legacy tags are cleared).
- `use_global_settings`: `true`.

Adoption / takeover:

- AdGuard Home v1.0.2 rejects creating a second client with the same IP or MAC.
  When a desired `hh-` client does not exist but an existing client (managed
  orphan or legacy manual client) overlaps one of the device's identifiers,
  sync updates that client in place to the desired name/IDs/settings instead of
  adding a new one.
- Among overlapping candidates, an exact identifier match is preferred, then
  the most overlapping identifiers, then a `hh-` managed client over a manual
  client, then client name for determinism. Unrelated manual clients are
  untouched.
- If the adopted legacy client contains a MAC and the Habit Hero device has no
  MAC yet, sync copies that MAC into `devices.mac_address` and the device's
  sighting (unless another device already owns it), and includes it in the
  adopted client IDs.
- Check is read-only: a legacy client that will be adopted appears as client
  `drift` (not as a blocking conflict) until Sync runs.

### Sync MAC from OPNsense

The **Sync MAC from OPNsense** action (`POST /api/admin/devices/sync-mac`)
pulls OPNsense identity mappings into existing Habit Hero devices:

- Sources: OPNsense ARP (non-expired LAN IPv4 entries) and the ISC DHCPv4
  leases/static-mapping list (`GET /api/dhcpv4/leases/searchLease`). Static
  leases take priority over dynamic leases/ARP; only RFC1918 IPv4 addresses are
  used.
- If a device has a MAC and OPNsense maps that MAC to an IP, update the device's
  IP to the mapped address.
- Otherwise, if a device has an IP and OPNsense maps that IP to a MAC, update
  the device's MAC.
- Never overwrite another Habit Hero device's IP/MAC; report an `ip-in-use` or
  `mac-in-use` conflict instead.
- After changes, sync affected AdGuard clients/rules and record a
  `DEVICE_IDENTITY_SYNC` audit entry.

### Sync State from AdGuard

The **Sync State from AdGuard** action (`POST /api/admin/devices/sync-state`)
reads AdGuard's live user rules (`GET /control/filtering/status` → `user_rules`)
and persists each device's state:

- A device is `blocked` when its `||*$client=<adguard_client_name>` catch-all
  block rule is present in AdGuard's user rules.
- Otherwise the device is `unlocked`.
- The action updates `devices.adguard_state` and
  `devices.adguard_state_synced_at` for every device, reports updated/unchanged
  counts and blocked/unlocked totals, and writes a `DEVICE_STATE_SYNC` audit
  entry.
- It does not change AdGuard rules or Habit Hero enforcement policy; it records
  what AdGuard currently reports. If AdGuard is unreachable it returns `502`
  and leaves stored states unchanged.

Rules for eligible devices:

- A device is **eligible** when it is active, belongs to a group, and has at
  least one identity (MAC or internal LAN IP). Inactive, unconfigured, loopback,
  and external-IP devices have no managed client and no generated rules.
- **Whitelist allow rules** for every enabled `whitelist_domains` row of the
  device's group: `@@||<domain>^$client=<adguard_client_name>`
- **Catch-all block rule** when the device is effectively blocked:
  `||*$client=<adguard_client_name>`

No `$ctag` block/allow rules are generated. Because AdGuard's `set_rules` call
replaces the full user-rule list, syncing removes old group tag rules.

Client naming:

- Sanitize the device name: lowercase, replace runs of characters outside
  `[a-z0-9]` with `-`, trim leading/trailing `-`, cap length; fallback `device`.
- Prefix `hh-`. If taken by another device, append `-2`, `-3`, etc.
- Stored in `devices.adguard_client_name`. Renaming a device updates the name;
  sync adds the new client, pushes new rules, then deletes the old `hh-` client.

## 6. Effective enforcement and actions

A user's active access redemption unlocks all active devices owned by that user.
The redemption's `group_id` remains for history/calendar; the rule builder uses
`user_id`.

For each eligible device, compute state in this order:

1. **Unlocked by an active redemption** if the owner has an active redemption
   (`status = 'ACTIVE'` and `ends_at > now()`). This overrides any force-block at
   device, user, or group level. The force-block flags stay set, so the block
   applies again when the redemption ends.
2. Otherwise **force-blocked** if `devices.force_blackout`, owner
   `users.force_blackout`, or its group `device_groups.force_blackout` is true.
3. Otherwise **unlocked** if any of:
   - an active bypass targeting the device;
   - an active bypass targeting the owner user;
   - an active bypass targeting the device's group.
   An active bypass has `status = 'ACTIVE'` and (`ends_at IS NULL` or `ends_at > now()`).
4. Otherwise **blocked**.

Force-block wins over manual bypasses and forever-unblock markers; an active
credit redemption overrides it until the pass ends. Creating a bypass clears the
force-block on that same target only (device bypass clears `devices.force_blackout`;
user bypass clears `users.force_blackout`; group bypass clears
`device_groups.force_blackout`). An individually force-blocked device stays
blocked during a user-level unblock until the device block is cleared.

Actions:

- **Block one device** — set `devices.force_blackout = true`.
- **Unblock one device** — clear `devices.force_blackout` and create a
  device-scoped `manual_bypass` using the existing duration/forever + required
  reason flow.
- **Block all of a user's devices** — set `users.force_blackout = true`.
- **Unblock all of a user's devices** — clear `users.force_blackout` and create a
  user-scoped `manual_bypass`.
- Existing group-level force blackout/bypass remains supported.
- All admin actions write `audit_logs`.

### 6.1 Forever-unblock markers (cross-instance)

Dev and prod Habit Hero instances can share one AdGuard Home. When prod creates a
forever bypass (`manual_bypass.ends_at IS NULL`) it unblocks the device, but the
other instance's scheduler would otherwise recompute its own (still "blocked")
state and re-push the catch-all block rule, re-blocking the device. To stop that,
a **forever-unblock marker** is written into AdGuard's user rules as a comment
line:

```
! hh:forever-unblock <client-name> <ISO-8601 timestamp>
```

- **Written** when a forever bypass is created (device, user, or group scope),
  for every managed client the bypass covers. The timestamp answers "when was
  this unblocked forever" and is written once (the first assert wins), so the
  marker stays stable across syncs.
- **Honored on every rule push**: a marked client that is NOT force-blocked is
  pushed WITHOUT its catch-all block rule, so automated syncs leave it
  unblocked. Markers are de-duplicated per client.
- **Removed when force-blackout is applied**: force-blackout (a UI Block) wins
  over the marker. Turning blackout ON removes the marker for the targeted
  clients and pushes the block rule, so the device re-blocks.
- **Stale markers are dropped**: a marker for a client this instance does not
  know is removed on the next sync.
- Markers live only in AdGuard rules — there is no database column or migration.
  A client whose marker is lost from AdGuard is re-marked the next time its
  instance syncs a forever bypass.

The enforcement scheduler tick is **configurable** (settings key
`enforcement.cadence_minutes`, default 5). Redemption and bypass creation push
immediately, so this tick is only for expiry and the periodic re-check / retry.

## 7. API

All routes remain admin-only except `/api/me`.

- `GET /api/admin/devices` — existing device fields (`group_id`, `group_name`,
  `mac_address`, `ip_address`, `is_active`) plus owner info, `adguard_client_name`,
  `force_blackout`, `last_seen_at`, per-user external IPs, users, groups, and
  last sync status.
- `POST /api/admin/devices` — create device: `userId`, `groupId`, `name`,
  `ipAddress`/`ip`, `macAddress`/`mac`, `isActive`. Internal IP only; optional MAC
  lookup from OPNsense when MAC is omitted. Duplicate MAC or active IP → `409`.
  Attempts a device sync and returns a warning if AdGuard fails.
- `PATCH /api/admin/devices/:id` — edit the same fields; validates/conflicts;
  regenerates `adguard_client_name` on rename; syncs.
- `DELETE /api/admin/devices/:id` — delete and sync (removes the managed client).
- `GET /api/admin/devices/check` — read-only comparison of devices, AdGuard
  clients, AdGuard rules, and OPNsense ARP. Returns connectivity, per-device
  client state (`synced`/`missing`/`drift`/`not-configured`/`unknown`), per-device
  rule state (desired vs live), per-device OPNsense state
  (`match`/`available`/`mismatch`/`not-seen`/`unknown`), orphan `hh-` clients,
  and conflicts.
- `POST /api/admin/devices/sync` — forced reconciliation: fill missing MACs from
  OPNsense without overwriting conflicts; add/update clients; push and verify
  rules; delete stale `hh-` clients. Serialized in-process. Returns `502` if
  AdGuard is unreachable or a client mutation fails.
- `POST /api/admin/devices/sync-mac` — pull OPNsense ARP/DHCP lease mappings into
  devices (MAC→IP preferred, IP→MAC fallback) and sync changed clients/rules.
  Returns `502` only when both OPNsense ARP and leases are unreachable.
- `POST /api/admin/devices/sync-state` — read live AdGuard user rules and update
  each device's stored `adguard_state` (`blocked`/`unlocked`) and sync timestamp.
  Returns `502` if AdGuard rules cannot be read.
- `POST /api/admin/force-blackout` — accepts `groupId`, `userId`, or `deviceId`,
  or no target for the existing all-groups behavior; body `{ enabled }`. Turning
  blackout ON also removes any forever-unblock marker for the targeted clients
  (see §6.1), so a UI Block wins over the marker.
- `POST /api/admin/bypass` — accepts exactly one of `groupId`, `userId`, or
  `deviceId`, plus `minutes`/`forever` and an optional `reason` (blank defaults to
  `Manual unblock`). Clears the matching
  force-block and creates the bypass. When `forever` is set, a forever-unblock
  marker is asserted for every managed client the bypass covers (§6.1).
- `POST /api/admin/sync` — existing "Sync to AdGuard Now" now forces device client
  sync and rules sync; keeps existing response fields and adds device sync info.
- `GET /api/admin/network-status` — returns per-user and per-device enforcement
  state using live AdGuard rules when reachable (desired vs actual, reason), plus
  connectivity, sync status, active redemptions, and active bypasses.
- `GET /api/me` — includes active passes and active bypasses targeting the user,
  one of the user's devices, or the user's group.

## 8. Check and sync mechanics

- `syncDevicesToAdGuard` computes desired clients from the DB. It compares against
  live clients: update changed IDs/name/tags, add missing when no client is
  adoptable, adopt overlapping legacy/managed clients in place, and delete
  managed clients with no desired device. Adds/updates/adoptions happen before
  rule sync; stale managed clients are deleted after rules are verified.
- Non-forced syncs skip when the desired client/rule state has not changed since
  the last successful push in this process (existing rule-sync pattern) so two
  Habit Hero instances sharing one AdGuard do not overwrite each other every tick.
  Manual syncs force reconciliation.
- Device sync is not run by the enforcement scheduler (configurable cadence,
  default 5 minutes — see §6.1). Triggers: login discovery change, admin device
  mutation, `POST /api/admin/devices/sync`, and `POST /api/admin/sync`.
- Rules sync verifies readback: after `set_rules`, `getUserRules()` must equal the
  desired set; otherwise the sync fails.
- Rules sync honors forever-unblock markers (§6.1): before pushing, it reads live
  AdGuard rules, and a marked client that is not force-blocked is pushed WITHOUT
  its catch-all block rule. Markers are carried across pushes and dropped when
  force-blackout is applied.
- Check never writes DB or AdGuard.

## 9. Admin UI

- `/admin/devices`:
  - AdGuard/OPNsense connectivity, last sync, **Check devices**, **Sync devices to
    AdGuard**.
  - **Sync MAC from OPNsense** pulls OPNsense ARP/static-lease mappings into
    existing devices and reports updated/unchanged/conflicting devices.
  - **Sync State from AdGuard** reads AdGuard's Filter rules and updates each
    device's stored **Blocked / Unlocked** state; the device row shows the
    synced state badge and sync time.
  - Per-user groups showing external IP(s), last seen, **Block all** and
    **Unblock all**.
  - Per-device rows: owner, group, MAC, internal IP, `hh-` client name, active
    state, last seen, effective state/reason, AdGuard client/rule check results,
    OPNsense check, plus **Block**, **Unblock**, edit, and remove.
  - Add-device form to configure a user's device and internal IP.
  - Unblock actions use the existing duration/forever + optional reason modal.
- `/admin`:
  - Enforcement card shows per-user and per-device states/reasons using live
    AdGuard state when reachable, with drift messaging.
  - Quick Override/Emergency Unblock can target a user (all devices) or a device,
    alongside existing group/household force-blackout behavior.
  - Keep **Sync to AdGuard Now**, updated for clients + rules.

## 10. Edge cases and failure behavior

- OPNsense unreachable/unauthorized/slow or IP not in ARP: login unaffected;
  sighting/IP-only device persists; check reports it; sync retries MAC fill.
- MAC owned by another user or ARP MAC conflicts with stored MAC: never
  reassign/overwrite; report conflict.
- Duplicate device IPs/MACs/legacy unowned devices: report in check; admin fixes.
- AdGuard unreachable or rule verification fails: DB changes still save; manual
  sync reports error; background errors logged.
- Duplicate IP/MAC clients are rejected by AdGuard; an overlapping legacy client
  is adopted in place, and rules target client names.
- Rename/delete ordering avoids leaving devices unruly; stale `hh-` clients are
  removed.
- Unrelated manual/non-`hh-` AdGuard clients and auto-clients are untouched.
  A manual client that overlaps a registered device's IP/MAC is adopted
  (renamed) by sync, so `rtee-hp` can become `hh-hp-omni14` and `deb1` can
  become `hh-one-tester-device`.
- Invalid/missing login IP: skip capture; login unaffected.
- Proxy trust: IP capture uses Express's resolved client IP under the existing
  reverse-proxy configuration; deployments must not expose the app directly
  without controlling `X-Forwarded-For`.

## 11. Security and privacy

- Login IPs are personal data: sightings and devices are admin-only; external IP
  lookup is never attempted.
- All admin inputs (IPs, MACs, UUIDs) are validated server-side; no shell commands
  are used for OPNsense/AdGuard integration.
- AdGuard client names are restricted to `[a-z0-9-]` so `$client=` rule syntax
  cannot be injected.
- Audit logs record admin block/unblock, device mutations, and sync results.

## 12. Non-goals

- IPv6/NDP MAC discovery or DHCP lease discovery.
- Automatic device merging beyond MAC/IP matching.
- Per-device credit redemptions (redemptions unlock all of a user's devices).
- OPNsense firewall/alias configuration.
- Device group CRUD.
- User self-service device editing.
- Manual external IP configuration.

## 13. Acceptance criteria

- A first internal login records the sighting, resolves MAC from OPNsense when
  available, and creates/updates a device owned by the user with an `hh-` client
  name.
- A repeat login from the same internal IP does not re-query OPNsense or duplicate
  the device. External and loopback logins never trigger OPNsense lookup or create
  devices.
- OPNsense failure does not fail login and leaves an IP-only device that later
  check/sync can resolve.
- Habit Hero creates `hh-<device>` AdGuard clients with internal IP and MAC, and
  rewrites user rules to `$client=<client-name>` allow/block rules with no ctag
  rules.
- Blocking a device adds only that device's catch-all rule; unblocking removes it.
- Blocking a user force-blocks all of their devices regardless of bypasses; an
  active credit redemption still unlocks them until the pass ends. Unblocking
  all clears the user block and creates a user bypass, while individually
  force-blocked devices remain blocked.
- An active redemption unlocks all of the redeeming user's active devices even
  when a device, user, or group force-block is set; the force-block resumes when
  the pass ends.
- Check reports AdGuard client/rule drift and OPNsense MAC status without mutating
  anything; sync repairs managed clients/rules, adopts overlapping legacy
  clients, and leaves unrelated manual clients untouched.
- `npm test` and `npm run build` pass.
