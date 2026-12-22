# Habit Hero — Credit Economy v1 (PM Defaults)

Seed targets: `work_types`, `access_packages`, ledger rules. All values are admin-tweakable defaults. Household timezone is configurable; fixed blocks are DST-safe.

> Credit rates and redemption prices below are unchanged. Whether a work type enforces its daily number as a hard limit, no limit, or a parent-review threshold is governed by the `cap_mode` rules in `spec.md` §7.2.

## 1. Base Unit & Exchange Rate
- **1 credit = 1 minute of internet access.** No conversion math for a 10-year-old: "credits are minutes."
- Fixed scheduled blocks sell at a small bulk discount vs. flexible chunks (see §3).

## 2. Work → Credit Table (daily earning ceiling ≈ 112 credits ≈ 1.9 h)

| Work Type | Verification | Rate (credit_per_unit) | Daily Cap (daily_cap_units) | Max Credits/Day |
|---|---|---|---|---|
| Khan Academy — Fractions & Decimals | AUTO | 2 credits / completed exercise | 8 exercises | 16 |
| Khan Academy — Multiplication & Division | AUTO | 2 credits / completed exercise | 8 exercises | 16 |
| Khan Academy — Word Problems (mixed) | AUTO | 2 credits / completed exercise | 4 exercises | 8 |
| Keybr | AUTO | 1 credit / minute practiced | 30 minutes | 30 |
| Chess (Lichess/Chess.com) | HYBRID (Lichess auto, Chess.com manual) | 1 credit / minute | 60 minutes | 60 |
| Chess Puzzles (Lichess) | AUTO | 1 credit / solved puzzle | 10 puzzles | 10 |
| Math Problems | MANUAL | 1 credit / correct problem | 20 problems | 20 |
| Bonus: Tidy Room / Help Chore | MANUAL | 10 credits / task | 2 tasks | 20 |

## 3. Redemption Menu

| Package | Type | Window | Minutes | Credit Cost |
|---|---|---|---|---|
| Morning Block | Fixed | 09:00–11:00 | 120 | 90 |
| Afternoon Block | Fixed | 13:00–15:30 | 150 | 120 |
| Evening Block | Fixed | 19:00–21:00 | 120 | 90 |
| Quick 30 | Flexible | Anytime, 30 min | 30 | 30 |
| Chunk 60 | Flexible | Anytime, 60 min | 60 | 55 |

## 4. Edge-Case Rules
- **Rollover:** Unused credits carry over indefinitely — no decay, no daily reset, so weekend plans can be saved up for.
- **Debt:** Redemption is blocked unless balance ≥ cost; admin deductions may push the balance negative, which blocks redemptions until repaid (ledger stays auditable, no silent debt forgiveness).
- **Double-counting:** Each auto-check awards only work with evidence timestamped after the last successful sync watermark (`evidence_json` + day watermark in `work_submissions`), so re-clicking Check My Work never re-awards the same minutes.
- **Stacking & mid-block expiry:** No stacking — redemption is blocked while a pass is SCHEDULED or ACTIVE (kid sees remaining time; admin can revoke to clear); fixed blocks always end at `window_end` and unused minutes are never refunded or carried.
- **Admin overrides:** Manual bonuses/deductions post instantly to `credit_ledger` with a mandatory reason and never expire; the separate Manual Bypass override auto-expires and never touches the ledger or credit state.

## 5. Rationale (one line each)
1. **Credits = minutes:** a kid can price rewards mentally with zero arithmetic, and every cost stays tweakable by editing one integer.
2. **Khan at 2/exercise, capped:** rewards real completed work (not passive video-watching) while the cap stops grind-farming.
3. **Chess and puzzles per unit, math per-problem:** chess pays 1 credit per minute up to 60 minutes/day; puzzles pay 1 credit per solved puzzle up to 10/day; math rewards discrete correct answers a parent can spot-check.

## Early-bird bonus (per work type)

Every work type can carry an optional **bonus window**: a start time, an end
time, and a multiplier (all configurable in Admin → Work & Credit Rules).
When work is submitted inside the window — measured against the household
wall clock — credits are multiplied by the bonus multiplier.

- Example: "Khan Academy — Fractions & Decimals" with window `00:00–11:00`
  and multiplier `2` pays **2× credits** for exercises done before 11 AM.
- The daily cap still counts **units**, not credits: a bonus never inflates
  the daily unit limit, it only pays extra credits for in-window work.
- End earlier than start means the window wraps past midnight (e.g.
  `22:00–06:00` = evening/overnight bonus).
- No window, or multiplier `1`, means today's behavior exactly.
- Applies to both automated syncs and kid manual submissions (one shared
  code path), and is shown in earn history as `bonus: early-bird bonus N× applied`.
4. **Bulk discount on fixed blocks:** scheduled blocks match household routines and make saving up worthwhile, while flexible chunks stay slightly pricier per minute.
5. **Indefinite rollover:** one of the few "save" mechanics kids actually use; no streaks/taxes needed for fairness.
6. **No stacking:** one active pass keeps enforcement state simple and prevents double-earning windows.
7. **Debt via admin deduction:** gives parents a correction lever without letting the kid go into automatic debt.
