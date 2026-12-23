-- Work categories: admin-managed groups for work types (manual Log work
-- groups by category; uncategorized types fall under "Other").
-- Apply once: psql "$DATABASE_URL" -f server/src/db/migrations/011-work-categories.sql
BEGIN;

CREATE TABLE IF NOT EXISTS work_categories (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 40),
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE work_types
  ADD COLUMN IF NOT EXISTS category_id UUID REFERENCES work_categories(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_work_types_category ON work_types(category_id);

-- Seed categories (idempotent).
INSERT INTO work_categories (name, sort_order)
VALUES ('Education', 1), ('Chess', 2), ('Chores', 3), ('Utility', 4)
ON CONFLICT (name) DO NOTHING;

-- Assign existing work types by name (idempotent: only NULL categories).
-- Chess types (by name or automation_key) -> Chess
UPDATE work_types SET category_id = (SELECT id FROM work_categories WHERE name = 'Chess')
WHERE category_id IS NULL
  AND (name ILIKE '%chess%' OR automation_key IN ('lichess', 'lichess_puzzles'));

-- Chore types (by name keywords) -> Chores
UPDATE work_types SET category_id = (SELECT id FROM work_categories WHERE name = 'Chores')
WHERE category_id IS NULL
  AND (name ILIKE '%bonus%' OR name ILIKE '%chore%' OR name ILIKE '%tidy%');

-- Education types (Khan, Keybr, Math by automation_key or name) -> Education
UPDATE work_types SET category_id = (SELECT id FROM work_categories WHERE name = 'Education')
WHERE category_id IS NULL
  AND (automation_key IN ('khan_fractions', 'khan_mult_div', 'khan_word_problems',
                          'khan_programming', 'khan_learning', 'keybr')
       OR name ILIKE '%khan%' OR name ILIKE '%keybr%' OR name ILIKE '%math%');

COMMIT;
