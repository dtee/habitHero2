-- Work Submission & Unified Work Line-Item Spec (specs/spec.md §7–§8).
-- Adds: per-work-type cap mode, separate calculated vs awarded credits,
-- household-timezone work date, durable automated-ingest identity (dedupe),
-- a review flag, and a CANCELLED submission state.
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/009-work-submission-spec.sql
BEGIN;

-- 1. Cap mode on work types ------------------------------------------------
-- One numeric threshold (daily_cap_units) whose meaning depends on the mode:
--   hard_cap    -> required daily unit limit; over-limit submissions rejected
--   uncapped    -> no daily limit (threshold ignored)
--   soft_review -> review threshold; over-threshold items flagged + held for review
ALTER TABLE work_types ADD COLUMN IF NOT EXISTS cap_mode TEXT;

-- Migrate existing numeric limits without changing the configured numbers:
--   a numeric daily_cap_units becomes hard_cap; NULL becomes uncapped.
-- (Spec §9.1: seeded types are not reclassified beyond this.)
UPDATE work_types SET cap_mode = 'hard_cap' WHERE cap_mode IS NULL AND daily_cap_units IS NOT NULL;
UPDATE work_types SET cap_mode = 'uncapped' WHERE cap_mode IS NULL AND daily_cap_units IS NULL;
UPDATE work_types SET cap_mode = 'hard_cap' WHERE cap_mode IS NULL; -- safety net

-- Mode must be one of the three known values.
ALTER TABLE work_types
  ADD CONSTRAINT work_types_cap_mode_check
  CHECK (cap_mode IN ('hard_cap','uncapped','soft_review'));

-- A configured threshold is required for hard_cap and soft_review.
ALTER TABLE work_types
  ADD CONSTRAINT work_types_cap_threshold_required
  CHECK (cap_mode = 'uncapped' OR daily_cap_units IS NOT NULL);

-- 2. Calculated vs awarded credits + work date + review flag + cancel ------
-- credits_calculated stays the submission-time snapshot. credits_awarded is
-- the amount actually written to the ledger (set on approval / auto-credit).
ALTER TABLE work_submissions
  ADD COLUMN IF NOT EXISTS credits_awarded INTEGER,
  ADD COLUMN IF NOT EXISTS work_date DATE,
  ADD COLUMN IF NOT EXISTS review_flag BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancellation_note TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_by UUID REFERENCES users(id);

-- Awarded credits can never be negative.
ALTER TABLE work_submissions
  ADD CONSTRAINT work_submissions_credits_awarded_nonneg
  CHECK (credits_awarded IS NULL OR credits_awarded >= 0);

-- Backfill: already-approved rows were awarded exactly credits_calculated.
UPDATE work_submissions
  SET credits_awarded = credits_calculated
  WHERE status = 'APPROVED' AND credits_awarded IS NULL;

-- Allow user cancellation without inventing a sixth visible status.
ALTER TABLE work_submissions DROP CONSTRAINT IF EXISTS work_submissions_status_check;
ALTER TABLE work_submissions
  ADD CONSTRAINT work_submissions_status_check
  CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED'));

-- 3. Durable automated-ingest identity (dedupe) ----------------------------
-- One row per ingested provider item / watermark delta. A unique key makes a
-- repeated or concurrent sync a no-op; the watermark advances only after the
-- submission + ledger commit succeed.
CREATE TABLE IF NOT EXISTS work_ingestions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_account_id  UUID REFERENCES user_accounts(id) ON DELETE SET NULL,
  work_type_id     UUID NOT NULL REFERENCES work_types(id) ON DELETE CASCADE,
  provider         TEXT NOT NULL,
  identity_key     TEXT NOT NULL,
  submission_id    UUID REFERENCES work_submissions(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_account_id, work_type_id, provider, identity_key)
);
CREATE INDEX IF NOT EXISTS idx_work_ingestions_lookup
  ON work_ingestions (user_id, work_type_id, provider);

-- 4. Backdating support (settings; off by default) -------------------------
-- 'backdating.enabled_days' = 0 keeps backdating off. When > 0, a manual Log
-- work submission may choose a work_date within that many past household days.
INSERT INTO settings (key, value, is_secret)
  VALUES ('backdating.enabled_days', '0', false)
  ON CONFLICT (key) DO NOTHING;

COMMIT;
