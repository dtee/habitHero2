# Changelog

## Unreleased

- Linked accounts can now be managed by both admins and standard users from the same UI (Admin → Users & Links, and the new Linked Accounts page at `/accounts`): add an account with a provider dropdown, update the profile link, update Khan Academy session cookies, and run a per-account Sync that awards today's credits and shows the site's collected attributes.
- "Check My Work (Auto)" and Automation Logs now show collected attributes (Keybr time today and lessons, Khan Academy new exercises and correct count, Lichess games and minutes).
- Active linked accounts are synced automatically every 2 hours between 08:00 and 20:00 (household timezone).
- Keybr and Khan Academy automated work types now auto-approve credits immediately on Sync instead of waiting in the admin approval queue.
- Khan Academy now also rewards Programming sessions and Videos/Walkthroughs/Articles, and Keybr carries leftover seconds between syncs so short sessions count.
- Lichess chess now pays 1 credit per minute (cap 60 minutes/day) and is auto-approved; solved Lichess puzzles pay 1 credit each under the new `Chess Puzzles (Lichess)` work type (cap 10/day).
