/**
 * Seed script — idempotent. Seeds device group/devices, whitelist, work types,
 * access packages, and default settings from specs/credit-economy.md.
 *
 * Users are provisioned by Pocket ID OIDC login (no local passwords). A fresh
 * database simply has no users until the first OIDC sign-in; no built-in
 * admin/kid accounts are seeded.
 */
import './env.js';
import { pool, query } from './pool.js';
import { generateClientName } from '../services/deviceIdentity.js';

const ADGUARD_URL = process.env.ADGUARD_URL ?? 'https://adguard.toptee.win/';
const OPNSENSE_URL = process.env.OPNSENSE_URL ?? 'https://opnsense.toptee.win/';
const TZ = process.env.HH_TIMEZONE ?? 'America/Los_Angeles';
const BROWSERLESS_URL = process.env.BROWSERLESS_URL ?? '';
const ADGUARD_USER = process.env.ADGUARD_USERNAME ?? '';
const ADGUARD_PASS = process.env.ADGUARD_PASSWORD ?? '';
const OPNSENSE_USER = process.env.OPNSENSE_USERNAME ?? '';
const OPNSENSE_PASS = process.env.OPNSENSE_PASSWORD ?? '';

async function seed() {
  await query(`BEGIN`);

  // --- Device group + devices --------------------------------------------
  const group = await query<{ id: string }>(
    `INSERT INTO device_groups (name, adguard_ctag, force_blackout)
     VALUES ('Raiden Devices', 'user_child', false)
     ON CONFLICT (name) DO UPDATE SET adguard_ctag = EXCLUDED.adguard_ctag
     RETURNING id`,
    []
  );
  const groupId = group.rows[0].id;

  const devices = [
    { name: 'Raiden Lenovo Go', mac: '44:67:52:03:df:8b', ip: '10.22.33.140' },
    { name: 'Raiden iPad', mac: null, ip: null },
    { name: 'Raiden Chromebook', mac: null, ip: null },
  ];
  const existingNames = await query<{ adguard_client_name: string }>(
    `SELECT adguard_client_name FROM devices`
  );
  const takenClientNames = new Set(existingNames.rows.map((r) => r.adguard_client_name));
  for (const d of devices) {
    const existing = await query<{ id: string }>(
      `SELECT id FROM devices WHERE name = $1`,
      [d.name]
    );
    if (existing.rows[0]) {
      continue;
    }
    const clientName = generateClientName(d.name, takenClientNames);
    takenClientNames.add(clientName);
    await query(
      `INSERT INTO devices
         (group_id, name, mac_address, ip_address, adguard_client_name)
       VALUES ($1, $2, $3, $4::inet, $5)`,
      [groupId, d.name, d.mac, d.ip, clientName]
    );
  }

  // --- Whitelist ------------------------------------------------------------
  const whitelist = [
    ['khanacademy.org', 'Education', null],
    ['kastatic.org', 'Education', null],
    ['keybr.com', 'Education', null],
    ['lichess.org', 'Chess', null],
    ['chess.com', 'Chess', null],
  ];
  for (const [domain, category, notes] of whitelist) {
    await query(
      `INSERT INTO whitelist_domains (group_id, domain, category, notes)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (group_id, domain) DO UPDATE SET category = EXCLUDED.category`,
      [groupId, domain, category, notes]
    );
  }

  // --- Work types (credit-economy.md §2) -----------------------------------
  // --- Work categories (admin-managed groups) -------------------------------
  const categories = ['Education', 'Chess', 'Chores', 'Utility'];
  const categoryIds: Record<string, string> = {};
  for (const [i, name] of categories.entries()) {
    const row = await query<{ id: string }>(
      `INSERT INTO work_categories (name, sort_order)
       VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET sort_order = EXCLUDED.sort_order
       RETURNING id`,
      [name, i + 1]
    );
    categoryIds[name] = row.rows[0].id;
  }

  // --- Work types (credit-economy.md §2) -----------------------------------
  const workTypes: Array<[string, string, number, number, string, string | null, boolean, string]> = [
    // name, unit, credit/unit, daily cap, mode, automation_key, auto_approve, category
    ['Khan Academy — Fractions & Decimals', 'exercise', 2, 8, 'AUTO', 'khan_fractions', true, 'Education'],
    ['Khan Academy — Multiplication & Division', 'exercise', 2, 8, 'AUTO', 'khan_mult_div', true, 'Education'],
    ['Khan Academy — Word Problems (mixed)', 'exercise', 2, 4, 'AUTO', 'khan_word_problems', true, 'Education'],
    ['Khan Academy — Programming', 'activity', 2, 8, 'AUTO', 'khan_programming', true, 'Education'],
    ['Khan Academy — Videos & Walkthroughs', 'activity', 1, 8, 'AUTO', 'khan_learning', true, 'Education'],
    ['Keybr Typing Practice', 'minute', 1, 30, 'AUTO', 'keybr', true, 'Education'],
    ['Chess Puzzles (Lichess)', 'puzzle', 1, 10, 'AUTO', 'lichess_puzzles', true, 'Chess'],
    ['Chess (Lichess / Chess.com)', 'minute', 1, 60, 'HYBRID', 'lichess', true, 'Chess'],
    ['Math Problems', 'problem', 1, 20, 'MANUAL', null, false, 'Education'],
    ['Bonus: Tidy Room / Help Chore', 'task', 10, 2, 'MANUAL', null, false, 'Chores'],
  ];
  for (const [name, unit, rate, cap, mode, key, auto, category] of workTypes) {
    await query(
      `INSERT INTO work_types (name, unit_label, credit_per_unit, daily_cap_units,
                               verification_mode, automation_key, auto_approve, category_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (name) DO UPDATE SET
         credit_per_unit = EXCLUDED.credit_per_unit,
         daily_cap_units = EXCLUDED.daily_cap_units,
         category_id = COALESCE(EXCLUDED.category_id, work_types.category_id)`,
      [name, unit, rate, cap, mode, key, auto, categoryIds[category] ?? null]
    );
  }

  // Watermarks are created lazily per (work type, linked account) by the
  // automation runner; there is nothing to seed before accounts exist.

  // --- Access packages (credit-economy.md §3) -------------------------------
  const packages = [
    ['Morning Block', 90, null, '09:00', '11:00'],
    ['Afternoon Block', 120, null, '13:00', '15:30'],
    ['Evening Block', 90, null, '19:00', '21:00'],
    ['Quick 30', 30, 30, null, null],
    ['Chunk 60', 55, 60, null, null],
  ];
  for (const [name, cost, minutes, start, end] of packages) {
    await query(
      `INSERT INTO access_packages (name, credit_cost, duration_minutes, window_start, window_end)
       VALUES ($1, $2, $3, $4::time, $5::time)
       ON CONFLICT (name) DO UPDATE SET
         credit_cost = EXCLUDED.credit_cost,
         duration_minutes = EXCLUDED.duration_minutes,
         window_start = EXCLUDED.window_start,
         window_end = EXCLUDED.window_end`,
      [name, cost, minutes, start, end]
    );
  }

  // --- Settings --------------------------------------------------------------
  const settings: Array<[string, string, boolean]> = [
    ['adguard.url', ADGUARD_URL, false],
    ['adguard.username', ADGUARD_USER, true],
    ['adguard.password', ADGUARD_PASS, true],
    ['opnsense.url', OPNSENSE_URL, false],
    ['opnsense.username', OPNSENSE_USER, true],
    ['opnsense.password', OPNSENSE_PASS, true],
    ['timezone', TZ, false],
    ['browserless.url', BROWSERLESS_URL, false],
  ];
  for (const [key, value, secret] of settings) {
    await query(
      `INSERT INTO settings (key, value, is_secret)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           is_secret = EXCLUDED.is_secret,
           updated_at = now()`,
      [key, value, secret]
    );
  }
  // Keybr profile is a per-user account now (user_accounts); drop the legacy key.
  await query(`DELETE FROM settings WHERE key = 'keybr.profile_url'`);

  await query(`COMMIT`);
  console.log('Seed complete.');
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
