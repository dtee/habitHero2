# Changelog

## Unreleased

- "Unblock Forever" now sticks across Habit Hero instances that share one AdGuard Home. When a forever unblock is created, a marker is written into AdGuard's user rules (`! hh:forever-unblock <client> <timestamp>`); every instance honors it and will not auto-reblock that device. A UI Block (force-blackout) still wins and removes the marker, so the device re-blocks. The marker records when the device was unblocked forever.
- The enforcement sync cadence is now configurable in Admin → Settings (`Enforcement Sync Cadence (minutes)`, default 5). It was a fixed 30-second tick. Redemption and bypass creation still push immediately.
- Linked accounts can now be managed by both admins and standard users from the same UI (Admin → Users & Links, and the new Linked Accounts page at `/accounts`): add an account with a provider dropdown, update the profile link, update Khan Academy session cookies, and run a per-account Sync that awards today's credits and shows the site's collected attributes.
- "Check My Work (Auto)" and Automation Logs now show collected attributes (Keybr time today and lessons, Khan Academy new exercises and correct count, Lichess games and minutes).
- Active linked accounts are synced automatically every 2 hours between 07:00 and 23:00 (household timezone), so the day's last sync lands at 11:00 PM and late activity is still collected.
- Keybr and Khan Academy automated work types now auto-approve credits immediately on Sync instead of waiting in the admin approval queue.
- Khan Academy now also rewards Programming sessions and Videos/Walkthroughs/Articles, and Keybr carries leftover seconds between syncs so short sessions count.
- Lichess chess now pays 1 credit per minute (cap 60 minutes/day) and is auto-approved; solved Lichess puzzles pay 1 credit each under the new `Chess Puzzles (Lichess)` work type (cap 10/day).
- Work types can now have an **early-bird bonus**: a configurable time window with a credit multiplier (e.g. Khan Academy fractions pay 2× when done before 11 AM). Configured per work type in Admin → Work & Credit Rules; the daily cap still counts units, so bonuses never inflate the daily limit. Applies to automated syncs and manual submissions, and shows in earn history as `bonus: early-bird bonus N× applied`.
