/**
 * Seed script — idempotent. Seeds users, device group/devices, whitelist,
 * work types, access packages, and default settings from
 * specs/credit-economy.md.
 *
 * Credentials come from env (never committed):
 *   ADMIN_USERNAME / ADMIN_PASSWORD
 *   KID_USERNAME   / KID_PASSWORD
 */
import { pool, query } from './pool.js';

const ADGUARD_URL = process.env.ADGUARD_URL ?? 'http://10.22.33.2';
const OPNSENSE_URL = process.env.OPNSENSE_URL ?? 'http://10.22.33.1';
const TZ = process.env.HH_TIMEZONE ?? 'America/Los_Angeles';
const KEYBR_PROFILE_URL =
  process.env.KEYBR_PROFILE_URL ?? 'https://www.keybr.com/profile/v28cjh9';
const BROWSERLESS_URL = process.env.BROWSERLESS_URL ?? '';
const ADGUARD_USER = process.env.ADGUARD_USERNAME ?? '';
const ADGUARD_PASS = process.env.ADGUARD_PASSWORD ?? '';
const OPNSENSE_USER = process.env.OPNSENSE_USERNAME ?? '';
const OPNSENSE_PASS = process.env.OPNSENSE_PASSWORD ?? '';

async function upsertUser(username: string, displayName: string, role: string, password: string) {
  const bcrypt = await import('bcryptjs');
  const hashed = await bcrypt.default.hash(password, 12);
  const existing = await query<{ id: string }>(
    `SELECT id FROM users WHERE username = $1`,
    [username]
  );
  if ((existing.rowCount ?? 0) > 0) {
    await query(
      `UPDATE users SET display_name = $1 WHERE username = $2`,
      [displayName, username]
    );
    return;
  }
  await query(
    `INSERT INTO users (username, display_name, role, password_hash)
     VALUES ($1, $2, $3, $4)`,
    [username, displayName, role, hashed]
  );
}

async function seed() {
  await query(`BEGIN`);

  // --- Users -------------------------------------------------------------
  await upsertUser(
    process.env.ADMIN_USERNAME ?? 'admin',
    process.env.ADMIN_DISPLAY ?? 'Parent',
    'ADMIN',
    process.env.ADMIN_PASSWORD ?? 'change-me-admin'
  );
  await upsertUser(
    process.env.KID_USERNAME ?? 'raiden',
    process.env.KID_DISPLAY ?? 'Raiden',
    'KID',
    process.env.KID_PASSWORD ?? 'change-me-kid'
  );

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
    { name: 'Raiden Lenovo Go', mac: '44:67:52:03:df:8b', ip: '10.22.33.140', adguard: '10.22.33.140' },
    { name: 'Raiden iPad', mac: null, ip: null, adguard: null },
    { name: 'Raiden Chromebook', mac: null, ip: null, adguard: null },
  ];
  for (const d of devices) {
    await query(
      `INSERT INTO devices (group_id, name, mac_address, ip_address, adguard_client_id)
       SELECT $1, $2, $3, $4::inet, $5
       WHERE NOT EXISTS (SELECT 1 FROM devices WHERE name = $2)`,
      [groupId, d.name, d.mac, d.ip, d.adguard]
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
  const workTypes = [
    // name, unit, credit/unit, daily cap, mode, automation_key, auto_approve
    ['Khan Academy — Fractions & Decimals', 'exercise', 2, 8, 'AUTO', 'khan_fractions', false],
    ['Khan Academy — Multiplication & Division', 'exercise', 2, 8, 'AUTO', 'khan_mult_div', false],
    ['Khan Academy — Word Problems (mixed)', 'exercise', 2, 4, 'AUTO', 'khan_word_problems', false],
    ['Keybr Typing Practice', 'minute', 1, 30, 'AUTO', 'keybr', false],
    ['Chess (Lichess / Chess.com)', '5-minute block', 1, 12, 'MANUAL', null, false],
    ['Math Problems', 'problem', 1, 20, 'MANUAL', null, false],
    ['Bonus: Tidy Room / Help Chore', 'task', 10, 2, 'MANUAL', null, false],
  ];
  for (const [name, unit, rate, cap, mode, key, auto] of workTypes) {
    await query(
      `INSERT INTO work_types (name, unit_label, credit_per_unit, daily_cap_units,
                               verification_mode, automation_key, auto_approve)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (name) DO UPDATE SET
         credit_per_unit = EXCLUDED.credit_per_unit,
         daily_cap_units = EXCLUDED.daily_cap_units`,
      [name, unit, rate, cap, mode, key, auto]
    );
  }

  // --- Watermark rows for AUTO work types -----------------------------------
  await query(
    `INSERT INTO provider_watermarks (work_type_id, last_synced_at, last_counter, synced_day)
     SELECT id, now(), 0, CURRENT_DATE FROM work_types
     WHERE automation_key IS NOT NULL
     ON CONFLICT (work_type_id) DO NOTHING`,
    []
  );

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
    ['keybr.profile_url', KEYBR_PROFILE_URL, false],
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

  await query(`COMMIT`);
  console.log('Seed complete.');
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});