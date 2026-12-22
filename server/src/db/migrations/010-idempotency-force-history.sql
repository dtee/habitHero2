-- Manual submit idempotency + force-block history for Calendar Month markers
-- (specs/spec.md §7.3, §8.3).
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/010-idempotency-force-history.sql
BEGIN;

-- 1. Idempotency key for manual Log work submissions -----------------------
ALTER TABLE work_submissions ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_work_submissions_user_idempotency
  ON work_submissions (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 2. Force-block intervals -------------------------------------------------
-- One row per target force-block turn-on; ended_at closes it. A user is
-- "parent-blocked" on a household day when any interval for them overlaps it.
CREATE TABLE IF NOT EXISTS force_block_intervals (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope       TEXT NOT NULL CHECK (scope IN ('USER','DEVICE','GROUP','ALL')),
  target_id   UUID,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at    TIMESTAMPTZ,
  created_by  UUID REFERENCES users(id),
  CHECK (ended_at IS NULL OR ended_at > started_at)
);
CREATE INDEX IF NOT EXISTS idx_force_block_intervals_user_time
  ON force_block_intervals (user_id, started_at, ended_at);

COMMIT;
