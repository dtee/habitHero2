-- Early-bird bonus: optional per-work-type credit multiplier window.
-- Work submitted between bonus_window_start and bonus_window_end (household
-- wall-clock time) earns credits × bonus_multiplier. NULL window = no bonus.
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/008-early-bird-bonus.sql
BEGIN;

ALTER TABLE work_types
  ADD COLUMN IF NOT EXISTS bonus_window_start TIME,
  ADD COLUMN IF NOT EXISTS bonus_window_end   TIME,
  ADD COLUMN IF NOT EXISTS bonus_multiplier   NUMERIC(4,2) NOT NULL DEFAULT 1 CHECK (bonus_multiplier >= 1);

COMMIT;
