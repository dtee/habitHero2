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

# Seed initial data (users, work types, packages, whitelist)
cd server && npx tsx src/db/seed.ts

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
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Seed script: admin credentials |
| `KID_USERNAME` / `KID_PASSWORD` | Seed script: kid credentials |

Integration credentials (AdGuard, OPNsense, Browserless) are stored in the `settings` table, editable via `/admin/settings` — not in env files.

## Architecture

```
specs/                    # Product & technical specifications
server/                   # Express + TypeScript backend
  src/db/schema.sql       # Fresh PostgreSQL schema (source of truth)
  src/db/seed.ts          # Idempotent seed data
  src/api/routes.ts       # All REST endpoints
  src/services/           # Credit ledger, auth, AdGuard, OPNsense, settings
  src/enforcement/        # RuleBuilder, SyncService, scheduler
  src/crawlers/           # Keybr + Khan Academy scrapers, watermark engine
web/                      # React + Vite + Tailwind frontend
  src/pages/              # Login, kid portal, admin console
```

## Credit Economy

See `specs/credit-economy.md` for the full table. Summary:
- 1 credit = 1 minute of internet
- Daily earning ceiling ~112 credits (~1.9h internet)
- Fixed blocks (Morning/Afternoon/Evening) at bulk discount vs flexible chunks
- No stacking; unused minutes not refunded; indefinite rollover

## Enforcement Flow

1. Kid redeems credits → ledger debit + redemption row
2. Scheduler (30s) activates/expires redemptions
3. RuleBuilder computes desired AdGuard rules from DB state
4. SyncService pushes rules to AdGuard Home
5. Manual bypass (emergency unblock) is a separate state machine — never touches credits

