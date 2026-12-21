/**
 * All REST routes. User routes under /api, admin routes under /api/admin.
 * Auth: OIDC session cookie; role middleware blocks standard users from admin routes.
 */
import express from 'express';
import { requireAuth, requireAdmin } from '../services/auth.js';
import { getBalance, getLifetime, appendLedger, computeCredits } from '../services/credit.js';
import { query, one, many } from '../db/pool.js';
import { AdGuardClient } from '../services/adguard.js';
import { OpnsenseClient } from '../services/opnsense.js';
import { getSettings, updateSetting, encryptSecret, type AppSettings } from '../services/settings.js';
import {
  normalizeProvider,
  normalizeLabel,
  normalizeIdentifier,
  normalizeSecretForProvider,
  sanitizeAccount,
  type UserAccountRow,
} from '../services/userAccounts.js';
import { runAutoCheck } from '../crawlers/runner.js';
import { syncEnforcement, getSyncStatus } from '../enforcement/sync.js';
import { buildDesiredRules } from '../enforcement/ruleBuilder.js';

const router = express.Router();

// Every /api/admin route is admin-only. Individual handlers also repeat the
// middleware as defense in depth, but this single guard ensures no admin route
// can be added without authorization.
router.use('/api/admin', requireAdmin);

// Safety net for async route handlers: Express 4 does NOT catch errors thrown
// inside an async handler (they become unhandled rejections and can kill the
// process). wrap() runs each function in order; if one is async and rejects
// (or any throws), the error becomes a 500 response instead of a crash.
type Handler = (req: express.Request, res: express.Response, next: express.NextFunction) => unknown;

function wrap(...fns: Handler[]) {
  const chain = (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    let idx = 0;
    const fail = (err: unknown): void => {
      console.error('Route handler error:', err);
      if (!res.headersSent) res.status(500).json({ error: (err as Error)?.message || 'internal error' });
      next(err instanceof Error ? err : new Error(String(err)));
    };
    const step = (): void => {
      if (idx >= fns.length) return;
      const fn = fns[idx++];
      try {
        const out = fn(req, res, step);
        if (out && typeof (out as Promise<unknown>).then === 'function') {
          (out as Promise<unknown>).catch(fail);
        }
      } catch (err) {
        fail(err);
      }
    };
    step();
  };
  return chain;
}

// ---------- Kid: dashboard / earn-today strip ----------
router.get('/api/me', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const balance = await getBalance(user.id);
  const lifetime = await getLifetime(user.id);

  // Earn-today strip: per work type, units used today vs cap, remaining credits
  const strip = await many<{ name: string; unit_label: string; credit_per_unit: number; daily_cap_units: string | null; used_today: string }>(
    `SELECT wt.name, wt.unit_label, wt.credit_per_unit, wt.daily_cap_units,
            COALESCE(SUM(ws.units_claimed) FILTER (WHERE ws.status IN ('APPROVED','PENDING')), 0) AS used_today
     FROM work_types wt
     LEFT JOIN work_submissions ws
       ON ws.work_type_id = wt.id
      AND ws.user_id = $1
      AND ws.submitted_at >= date_trunc('day', now() AT TIME ZONE (SELECT value FROM settings WHERE key = 'timezone'))
     WHERE wt.is_active = true
     GROUP BY wt.id, wt.name, wt.unit_label, wt.credit_per_unit, wt.daily_cap_units
     ORDER BY wt.credit_per_unit DESC`,
    [user.id]
  );

  // Active pass (redemption) + bypass, for the internet-status banner
  const pass = await one<{ starts_at: Date; ends_at: Date; package_name: string }>(
    `SELECT r.starts_at, r.ends_at, ap.name AS package_name
     FROM access_redemptions r
     JOIN access_packages ap ON ap.id = r.package_id
     WHERE r.user_id = $1 AND r.status IN ('SCHEDULED','ACTIVE') AND r.ends_at > now()
     ORDER BY r.starts_at DESC LIMIT 1`,
    [user.id]
  );

  const bypass = await one<{ ends_at: Date | null; reason: string }>(
    `SELECT mb.ends_at, mb.reason
     FROM manual_bypass mb
     JOIN device_groups dg ON dg.id = mb.group_id
     WHERE mb.status = 'ACTIVE' AND (mb.ends_at IS NULL OR mb.ends_at > now())
     ORDER BY mb.ends_at DESC NULLS FIRST LIMIT 1`,
    []
  );

  res.json({
    user,
    balance,
    lifetime,
    earnToday: strip.map((s) => ({
      name: s.name,
      unitLabel: s.unit_label,
      creditPerUnit: s.credit_per_unit,
      cap: s.daily_cap_units ? Number(s.daily_cap_units) : null,
      usedToday: Number(s.used_today),
      remainingCredits: s.daily_cap_units
        ? Math.round(Math.max(0, Number(s.daily_cap_units) - Number(s.used_today)) * s.credit_per_unit)
        : null,
    })),
    activePass: pass
      ? { packageName: pass.package_name, startsAt: pass.starts_at, endsAt: pass.ends_at }
      : null,
    activeBypass: bypass ? { endsAt: bypass.ends_at, reason: bypass.reason } : null,
  });
}));

// ---------- Kid: manual submission ----------
router.post('/api/submissions', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const { workTypeId, units, note } = req.body ?? {};
  if (!workTypeId || !units || Number(units) <= 0) {
    return res.status(400).json({ error: 'workTypeId and positive units required' });
  }
  let result: { credits: number; capped: boolean };
  try {
    result = await computeCredits(workTypeId, user.id, Number(units));
  } catch (err) {
    // Invalid or inactive work type. Express 4 does NOT catch async throws,
    // so an unhandled rejection here used to kill the whole server process.
    // Return a 4xx instead.
    return res.status(400).json({ error: 'invalid or inactive work type', detail: (err as Error).message });
  }
  const sub = await query<{ id: string }>(
    `INSERT INTO work_submissions (user_id, work_type_id, units_claimed, credits_calculated, source, status, notes)
     VALUES ($1, $2, $3, $4, 'MANUAL', 'PENDING', $5)
     RETURNING id`,
    [user.id, workTypeId, Number(units), result.credits, note ?? null]
  );
  res.json({ submissionId: sub.rows[0].id, credits: result.credits, capped: result.capped });
}));

// ---------- Kid: auto-check trigger ----------
router.post('/api/automation/run', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const run = await runAutoCheck(user.id, 'KID_BUTTON');
  res.json(run);
}));

// ---------- Kid: history ----------
router.get('/api/history', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const submissions = await many(
    `SELECT ws.*, wt.name AS work_type_name
     FROM work_submissions ws
     JOIN work_types wt ON wt.id = ws.work_type_id
     WHERE ws.user_id = $1
     ORDER BY ws.submitted_at DESC
     LIMIT 50`,
    [user.id]
  );
  const redemptions = await many(
    `SELECT r.*, ap.name AS package_name
     FROM access_redemptions r
     JOIN access_packages ap ON ap.id = r.package_id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC
     LIMIT 50`,
    [user.id]
  );
  const ledger = await many(
    `SELECT l.created_at, l.delta, l.reason, ap.name AS package_name
     FROM credit_ledger l
     LEFT JOIN access_redemptions ar ON ar.id = l.redemption_id
     LEFT JOIN access_packages ap ON ap.id = ar.package_id
     WHERE l.user_id = $1
     ORDER BY l.created_at DESC
     LIMIT 50`,
    [user.id]
  );
  res.json({ submissions, redemptions, ledger });
}));

// ---------- Kid: packages + redeem ----------
router.get('/api/packages', wrap(requireAuth, async (req, res) => {
  const packages = await many(
    `SELECT id, name, credit_cost, duration_minutes, window_start, window_end
     FROM access_packages WHERE is_active = true ORDER BY credit_cost`
  );
  const balance = await getBalance((req.session as any).user.id);
  const activePass = await one(
    `SELECT 1 FROM access_redemptions
     WHERE user_id = $1 AND status IN ('SCHEDULED','ACTIVE') AND ends_at > now()`,
    [(req.session as any).user.id]
  );
  const locked = !!activePass;
  res.json({
    packages: packages.map((p) => ({
      ...p,
      fitsBalance: Number(p.credit_cost) <= balance,
    })),
    balance,
    lockedByActivePass: locked,
  });
}));

router.post('/api/redemptions', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const { packageId } = req.body ?? {};
  const pkg = await one<{ id: string; name: string; credit_cost: number; duration_minutes: number | null; window_start: string | null; window_end: string | null }>(
    `SELECT id, name, credit_cost, duration_minutes, window_start, window_end
     FROM access_packages WHERE id = $1 AND is_active = true`,
    [packageId]
  );
  if (!pkg) return res.status(404).json({ error: 'package not found' });

  // No stacking: block if a pass is already SCHEDULED/ACTIVE
  const active = await one(
    `SELECT 1 FROM access_redemptions
     WHERE user_id = $1 AND status IN ('SCHEDULED','ACTIVE') AND ends_at > now()`,
    [user.id]
  );
  if (active) return res.status(409).json({ error: 'internet unlock already in progress' });

  // Balance check (debt rule: negative balance blocks redemption until repaid)
  const balance = await getBalance(user.id);
  if (balance < pkg.credit_cost) {
    return res.status(400).json({ error: 'not enough credits', balance, needed: pkg.credit_cost });
  }

  // Device group: kid's group (first active group in MVP)
  const group = await one<{ id: string }>(
    `SELECT dg.id FROM device_groups dg
     JOIN devices d ON d.group_id = dg.id
     WHERE d.is_active = true LIMIT 1`
  );
  if (!group) return res.status(500).json({ error: 'no device group configured' });

  // Compute window
  const tz = (await getSettings()).timezone;
  let startsAt: Date, endsAt: Date;
  if (pkg.duration_minutes) {
    // Flexible: starts now
    startsAt = new Date();
    endsAt = new Date(startsAt.getTime() + pkg.duration_minutes * 60_000);
  } else {
    // Fixed block: starts at window_start today (or tomorrow if the window
    // has already passed today). Use 24-hour local time in the configured
    // timezone — toLocaleString('en-US') yields 12-hour ("7:53:20 PM"), which
    // mis-parsed PM as AM and scheduled a past window as ACTIVE.
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = fmt.formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '0';
    const nowH = Number(get('hour'));
    const nowM = Number(get('minute'));
    const nowMinutes = nowH * 60 + nowM;
    const [wsH, wsM] = pkg.window_start!.split(':').map(Number);
    const windowMinutes = wsH * 60 + wsM;
    const todayOrTomorrow = nowMinutes > windowMinutes ? 1 : 0;
    // Build the window start as a local-time wall clock, then convert to UTC.
    // setDate/setHours operate in the OS timezone; the OS tz matches the
    // configured household tz in this deployment (America/Los_Angeles).
    const start = new Date(Date.now() + todayOrTomorrow * 86_400_000);
    start.setHours(wsH, wsM, 0, 0);
    const [weH, weM] = pkg.window_end!.split(':').map(Number);
    const end = new Date(start);
    end.setHours(weH, weM, 0, 0);
    // If the window_end is earlier than window_start (crosses midnight), the
    // end belongs to the next day.
    if (end <= start) end.setDate(end.getDate() + 1);
    startsAt = start;
    endsAt = end;
  }

  const redemption = await query<{ id: string }>(
    `INSERT INTO access_redemptions (user_id, group_id, package_id, credits_spent, starts_at, ends_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [user.id, group.id, pkg.id, pkg.credit_cost, startsAt, endsAt, startsAt <= new Date() ? 'ACTIVE' : 'SCHEDULED']
  );

  // Ledger debit (append-only)
  await appendLedger({
    userId: user.id,
    delta: -pkg.credit_cost,
    reason: `Redeemed ${pkg.name}`,
    redemptionId: redemption.rows[0].id,
    createdBy: user.id,
  });

  // Push enforcement immediately
  await syncEnforcement();

  res.json({
    redemptionId: redemption.rows[0].id,
    packageName: pkg.name,
    startsAt,
    endsAt,
    creditsSpent: pkg.credit_cost,
    balanceAfter: balance - pkg.credit_cost,
  });
}));

// ---------- Admin: approval queue ----------
router.get('/api/admin/submissions', wrap(requireAdmin, async (req, res) => {
  const subs = await many(
    `SELECT ws.*, wt.name AS work_type_name, u.display_name AS user_name
     FROM work_submissions ws
     JOIN work_types wt ON wt.id = ws.work_type_id
     JOIN users u ON u.id = ws.user_id
     WHERE ws.status = 'PENDING'
     ORDER BY ws.submitted_at`
  );
  res.json({ submissions: subs });
}));

router.post('/api/admin/submissions/:id/approve', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id } = req.params as { id: string };
  const { creditsOverride } = req.body ?? {};
  const sub = await one<{ id: string; user_id: string; work_type_id: string; credits_calculated: number; units_claimed: string }>(
    `SELECT id, user_id, work_type_id, credits_calculated, units_claimed FROM work_submissions WHERE id = $1 AND status = 'PENDING'`,
    [id]
  );
  if (!sub) return res.status(404).json({ error: 'submission not found or not pending' });

  const credits = creditsOverride ?? sub.credits_calculated;
  await query(
    `UPDATE work_submissions SET status = 'APPROVED', reviewed_by = $1, reviewed_at = now(),
     credits_calculated = $2, review_note = $3 WHERE id = $4`,
    [admin.id, credits, creditsOverride ? 'credit overridden by admin' : null, id]
  );
  await appendLedger({
    userId: sub.user_id,
    delta: credits,
    reason: `Approved submission ${id}`,
    submissionId: id,
    createdBy: admin.id,
  });
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'SUBMISSION_APPROVED', $2, $3)`,
    [admin.id, id, JSON.stringify({ credits })]
  );
  res.json({ ok: true, credits });
}));

router.post('/api/admin/submissions/:id/reject', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id } = req.params as { id: string };
  const { reason } = req.body ?? {};
  const sub = await one<{ id: string }>(
    `SELECT id FROM work_submissions WHERE id = $1 AND status = 'PENDING'`,
    [id]
  );
  if (!sub) return res.status(404).json({ error: 'submission not found or not pending' });
  await query(
    `UPDATE work_submissions SET status = 'REJECTED', reviewed_by = $1, reviewed_at = now(), review_note = $2 WHERE id = $3`,
    [admin.id, reason ?? null, id]
  );
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'SUBMISSION_REJECTED', $2, $3)`,
    [admin.id, id, JSON.stringify({ reason })]
  );
  res.json({ ok: true });
}));

// ---------- Admin: calendar (day-over-day) ----------
router.get('/api/admin/calendar', wrap(requireAdmin, async (req, res) => {
  const date = (req.query.date as string) ?? new Date().toISOString().slice(0, 10);
  const dayCredits = await many(
    `SELECT wt.name AS work_type, SUM(l.delta) AS credits, COUNT(*) AS entries
     FROM credit_ledger l
     JOIN work_submissions ws ON ws.id = l.submission_id
     JOIN work_types wt ON wt.id = ws.work_type_id
     WHERE l.created_at::date = $1 AND l.delta > 0
     GROUP BY wt.name ORDER BY credits DESC`,
    [date]
  );
  const daySubmissions = await many(
    `SELECT ws.status, COUNT(*) AS count, SUM(ws.credits_calculated) AS credits
     FROM work_submissions ws WHERE ws.submitted_at::date = $1
     GROUP BY ws.status`,
    [date]
  );
  const dayRedemptions = await many(
    `SELECT ap.name AS package, r.status, r.starts_at, r.ends_at, r.credits_spent
     FROM access_redemptions r JOIN access_packages ap ON ap.id = r.package_id
     WHERE r.created_at::date = $1`,
    [date]
  );
  const dayBypasses = await many(
    `SELECT mb.reason, mb.starts_at, mb.ends_at, u.display_name AS requested_by
     FROM manual_bypass mb JOIN users u ON u.id = mb.requested_by
     WHERE mb.created_at::date = $1`,
    [date]
  );
  res.json({ date, credits: dayCredits, submissions: daySubmissions, redemptions: dayRedemptions, bypasses: dayBypasses });
}));

// ---------- Admin: overrides (bonus/deduct) ----------
router.post('/api/admin/overrides', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { userId, delta, reason } = req.body ?? {};
  if (!userId || !delta || !reason) return res.status(400).json({ error: 'userId, delta, and reason required' });
  await appendLedger({ userId, delta: Number(delta), reason, createdBy: admin.id });
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'CREDIT_OVERRIDDEN', $2, $3)`,
    [admin.id, userId, JSON.stringify({ delta, reason })]
  );
  res.json({ ok: true });
}));

// ---------- Admin: emergency bypass ----------
router.post('/api/admin/bypass', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { groupId, minutes: rawMinutes, forever: rawForever, reason } = req.body ?? {};
  const forever = rawForever === true || rawMinutes === null || rawMinutes === 'forever';
  const minutes = forever ? null : Number(rawMinutes);
  if (!groupId || !reason || (!forever && (!Number.isFinite(minutes) || (minutes as number) <= 0))) {
    return res.status(400).json({ error: 'groupId, positive minutes (or forever), and reason required' });
  }
  const group = await one<{ id: string }>(`SELECT id FROM device_groups WHERE id = $1`, [groupId]);
  if (!group) return res.status(404).json({ error: 'group not found' });
  const endsAt = forever ? null : new Date(Date.now() + (minutes as number) * 60_000);
  const bypass = await query<{ id: string }>(
    `INSERT INTO manual_bypass (group_id, requested_by, reason, starts_at, ends_at, status)
     VALUES ($1, $2, $3, now(), $4, 'ACTIVE') RETURNING id`,
    [group.id, admin.id, reason, endsAt]
  );
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'BYPASS_CREATED', $2, $3)`,
    [admin.id, bypass.rows[0].id, JSON.stringify({ minutes, forever, reason })]
  );
  await syncEnforcement();
  res.json({ ok: true, bypassId: bypass.rows[0].id, endsAt, forever });
}));

// ---------- Admin: force blackout (kill-switch, spec.md §3.B.1) ----------
// Overrides passes AND bypasses for the group: pushes the catch-all block
// rule regardless of active redemptions. Toggling off restores normal
// redemption/bypass logic.
router.post('/api/admin/force-blackout', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { groupId, enabled } = req.body ?? {};
  const on = enabled ?? true; // default: turn blackout ON
  let group: { id: string; name: string } | undefined;
  if (groupId) {
    const g = await one<{ id: string; name: string }>(`SELECT id, name FROM device_groups WHERE id = $1`, [groupId]);
    if (!g) return res.status(404).json({ error: 'group not found' });
    group = g;
  } else {
    const groups = await many<{ id: string; name: string }>(`SELECT id, name FROM device_groups ORDER BY name`);
    if (groups.length === 0) return res.status(500).json({ error: 'no device groups configured' });
    // No groupId: apply to ALL groups (household-wide kill-switch)
    await query(`UPDATE device_groups SET force_blackout = $1`, [on]);
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'FORCE_BLACKOUT', 'all', $2)`,
      [admin.id, JSON.stringify({ enabled: on })]
    );
    await syncEnforcement();
    return res.json({ ok: true, scope: 'all', enabled: on, groups: groups.map((g) => g.name) });
  }
  await query(`UPDATE device_groups SET force_blackout = $1 WHERE id = $2`, [on, group.id]);
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'FORCE_BLACKOUT', $2, $3)`,
    [admin.id, group.id, JSON.stringify({ enabled: on })]
  );
  await syncEnforcement();
  res.json({ ok: true, groupId: group.id, groupName: group.name, enabled: on });
}));

// ---------- Admin: whitelist / work types / packages / devices CRUD ----------
router.get('/api/admin/whitelist', wrap(requireAdmin, async (_req, res) => {
  const rows = await many(`SELECT * FROM whitelist_domains ORDER BY category, domain`);
  res.json({ whitelist: rows });
}));

router.post('/api/admin/whitelist', wrap(requireAdmin, async (req, res) => {
  const { groupId, domain, category, notes } = req.body ?? {};
  if (!groupId || !domain) return res.status(400).json({ error: 'groupId and domain required' });
  await query(
    `INSERT INTO whitelist_domains (group_id, domain, category, notes)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (group_id, domain) DO UPDATE SET category = EXCLUDED.category, notes = EXCLUDED.notes`,
    [groupId, domain, category ?? 'Education', notes ?? null]
  );
  await syncEnforcement();
  res.json({ ok: true });
}));

router.delete('/api/admin/whitelist/:id', wrap(requireAdmin, async (req, res) => {
  await query(`DELETE FROM whitelist_domains WHERE id = $1`, [req.params.id as string]);
  await syncEnforcement();
  res.json({ ok: true });
}));

router.get('/api/admin/work-types', wrap(requireAdmin, async (_req, res) => {
  const rows = await many(`SELECT * FROM work_types ORDER BY name`);
  res.json({ workTypes: rows });
}));

router.post('/api/admin/work-types', wrap(requireAdmin, async (req, res) => {
  const { name, unitLabel, creditPerUnit, dailyCapUnits, verificationMode, automationKey, autoApprove } = req.body ?? {};
  if (!name || !unitLabel || !creditPerUnit || !verificationMode) {
    return res.status(400).json({ error: 'name, unitLabel, creditPerUnit, verificationMode required' });
  }
  await query(
    `INSERT INTO work_types (name, unit_label, credit_per_unit, daily_cap_units, verification_mode, automation_key, auto_approve)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (name) DO UPDATE SET
       credit_per_unit = EXCLUDED.credit_per_unit,
       daily_cap_units = EXCLUDED.daily_cap_units,
       auto_approve = EXCLUDED.auto_approve`,
    [name, unitLabel, Number(creditPerUnit), dailyCapUnits ? Number(dailyCapUnits) : null, verificationMode, automationKey ?? null, autoApprove ?? false]
  );
  res.json({ ok: true });
}));

router.get('/api/admin/packages', wrap(requireAdmin, async (_req, res) => {
  const rows = await many(`SELECT * FROM access_packages ORDER BY credit_cost`);
  res.json({ packages: rows });
}));

router.post('/api/admin/packages', wrap(requireAdmin, async (req, res) => {
  const { name, creditCost, durationMinutes, windowStart, windowEnd } = req.body ?? {};
  if (!name || !creditCost) return res.status(400).json({ error: 'name and creditCost required' });
  await query(
    `INSERT INTO access_packages (name, credit_cost, duration_minutes, window_start, window_end)
     VALUES ($1, $2, $3, $4::time, $5::time)
     ON CONFLICT (name) DO UPDATE SET
       credit_cost = EXCLUDED.credit_cost,
       duration_minutes = EXCLUDED.duration_minutes,
       window_start = EXCLUDED.window_start,
       window_end = EXCLUDED.window_end`,
    [name, Number(creditCost), durationMinutes ? Number(durationMinutes) : null, windowStart ?? null, windowEnd ?? null]
  );
  res.json({ ok: true });
}));

router.get('/api/admin/devices', wrap(requireAdmin, async (_req, res) => {
  const rows = await many(
    `SELECT d.*, dg.name AS group_name FROM devices d JOIN device_groups dg ON dg.id = d.group_id ORDER BY dg.name, d.name`
  );
  res.json({ devices: rows });
}));

router.post('/api/admin/devices', wrap(requireAdmin, async (req, res) => {
  const { groupId, name, mac, ip, adguardClientId } = req.body ?? {};
  if (!groupId || !name) return res.status(400).json({ error: 'groupId and name required' });
  await query(
    `INSERT INTO devices (group_id, name, mac_address, ip_address, adguard_client_id)
     VALUES ($1, $2, $3, $4::inet, $5)`,
    [groupId, name, mac ?? null, ip ?? null, adguardClientId ?? null]
  );
  res.json({ ok: true });
}));

// ---------- Admin: users & linked accounts ----------
router.get('/api/admin/users', wrap(requireAdmin, async (_req, res) => {
  const users = await many<{ id: string; external_id: string; username: string | null; email: string | null; display_name: string; role: string; created_at: Date; last_login_at: Date | null }>(
    `SELECT id, external_id, username, email, display_name, role, created_at, last_login_at
     FROM users ORDER BY role DESC, username`
  );
  const accounts = await many<UserAccountRow>(
    `SELECT id, user_id, provider, label, identifier, secret_encrypted, is_active, created_at, updated_at
     FROM user_accounts ORDER BY provider, created_at`
  );
  res.json({
    users: users.map((u) => ({
      id: u.id,
      externalId: u.external_id,
      username: u.username,
      email: u.email,
      displayName: u.display_name,
      role: u.role,
      createdAt: u.created_at,
      lastLoginAt: u.last_login_at,
      accounts: accounts
        .filter((a) => a.user_id === u.id)
        .map((a) => sanitizeAccount(a)),
    })),
  });
}));

router.post('/api/admin/users/:id/accounts', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id } = req.params as { id: string };
  const { provider: rawProvider, label: rawLabel, identifier: rawIdentifier, secret: rawSecret } = req.body ?? {};
  const provider = normalizeProvider(rawProvider);
  if (!provider) return res.status(400).json({ error: 'provider must be a lowercase slug (a-z, 0-9, _, -)' });
  const identifier = normalizeIdentifier(provider, rawIdentifier);
  if (!identifier) {
    return res.status(400).json({ error: `identifier is invalid for provider ${provider}` });
  }
  const label = normalizeLabel(rawLabel);
  const secretResult = normalizeSecretForProvider(provider, rawSecret);
  if (secretResult.error) return res.status(400).json({ error: secretResult.error });
  const user = await one<{ id: string }>(`SELECT id FROM users WHERE id = $1`, [id]);
  if (!user) return res.status(404).json({ error: 'user not found' });
  try {
    const account = await one<UserAccountRow>(
      `INSERT INTO user_accounts (user_id, provider, label, identifier, secret_encrypted, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       RETURNING id, user_id, provider, label, identifier, secret_encrypted, is_active, created_at, updated_at`,
      [id, provider, label, identifier, secretResult.value ? encryptSecret(secretResult.value) : null]
    );
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'USER_ACCOUNT_CREATED', $2, $3)`,
      [admin.id, account!.id, JSON.stringify({ provider, identifier })]
    );
    res.json({ ok: true, account: sanitizeAccount(account!) });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      return res.status(409).json({ error: 'this account is already linked to the user' });
    }
    throw err;
  }
}));

router.patch('/api/admin/users/:id/accounts/:accountId', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id, accountId } = req.params as { id: string; accountId: string };
  const existing = await one<UserAccountRow>(
    `SELECT id, user_id, provider, label, identifier, secret_encrypted, is_active, created_at, updated_at
     FROM user_accounts WHERE id = $1 AND user_id = $2`,
    [accountId, id]
  );
  if (!existing) return res.status(404).json({ error: 'account not found' });

  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider =
    body.provider !== undefined ? normalizeProvider(body.provider) : existing.provider;
  if (!provider) return res.status(400).json({ error: 'provider must be a lowercase slug (a-z, 0-9, _, -)' });

  const identifier =
    body.identifier !== undefined
      ? normalizeIdentifier(provider, body.identifier)
      : normalizeIdentifier(provider, existing.identifier);
  if (!identifier) {
    return res.status(400).json({ error: `identifier is invalid for provider ${provider}` });
  }

  const label = body.label !== undefined ? normalizeLabel(body.label) : existing.label;
  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : existing.is_active;

  let secretEncrypted = existing.secret_encrypted;
  if (body.clearSecret === true) {
    secretEncrypted = null;
  } else if (body.secret !== undefined && String(body.secret ?? '').trim() !== '') {
    const secretResult = normalizeSecretForProvider(provider, body.secret);
    if (secretResult.error) return res.status(400).json({ error: secretResult.error });
    secretEncrypted = secretResult.value ? encryptSecret(secretResult.value) : null;
  }

  try {
    const updated = await one<UserAccountRow>(
      `UPDATE user_accounts
       SET provider = $1, label = $2, identifier = $3, secret_encrypted = $4,
           is_active = $5, updated_at = now()
       WHERE id = $6 AND user_id = $7
       RETURNING id, user_id, provider, label, identifier, secret_encrypted, is_active, created_at, updated_at`,
      [provider, label, identifier, secretEncrypted, isActive, accountId, id]
    );
    if (!updated) return res.status(404).json({ error: 'account not found' });
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'USER_ACCOUNT_UPDATED', $2, $3)`,
      [admin.id, accountId, JSON.stringify({ provider, identifier, isActive })]
    );
    res.json({ ok: true, account: sanitizeAccount(updated) });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      return res.status(409).json({ error: 'this account is already linked to the user' });
    }
    throw err;
  }
}));

router.delete('/api/admin/users/:id/accounts/:accountId', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id, accountId } = req.params as { id: string; accountId: string };
  const deleted = await one<{ id: string; provider: string; identifier: string }>(
    `DELETE FROM user_accounts WHERE id = $1 AND user_id = $2
     RETURNING id, provider, identifier`,
    [accountId, id]
  );
  if (!deleted) return res.status(404).json({ error: 'account not found' });
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'USER_ACCOUNT_DELETED', $2, $3)`,
    [admin.id, accountId, JSON.stringify({ provider: deleted.provider, identifier: deleted.identifier })]
  );
  res.json({ ok: true });
}));

// ---------- Admin: automation logs ----------
router.get('/api/admin/automation', wrap(requireAdmin, async (_req, res) => {
  const runs = await many(
    `SELECT ar.*, u.display_name AS user_name, u.email AS user_email
     FROM automation_runs ar
     LEFT JOIN users u ON u.id = ar.user_id
     ORDER BY ar.started_at DESC LIMIT 30`
  );
  res.json({ runs });
}));

// ---------- Admin: settings + connectivity test ----------
router.get('/api/admin/settings', wrap(requireAdmin, async (_req, res) => {
  const s = await getSettings();
  // Never expose secret values — only whether they are set
  res.json({
    adguardUrl: s.adguardUrl,
    adguardUsernameSet: !!s.adguardUsername,
    adguardPasswordSet: !!s.adguardPassword,
    opnsenseUrl: s.opnsenseUrl,
    opnsenseUsernameSet: !!s.opnsenseUsername,
    opnsensePasswordSet: !!s.opnsensePassword,
    timezone: s.timezone,
    browserlessUrl: s.browserlessUrl,
  });
}));

router.post('/api/admin/settings', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { key, value, isSecret } = req.body ?? {};
  if (!key || value === undefined) return res.status(400).json({ error: 'key and value required' });
  await updateSetting(key, String(value), isSecret ?? false, admin.id);
  await query(
    `INSERT INTO audit_logs (actor_id, action, target) VALUES ($1, 'SETTINGS_UPDATED', $2)`,
    [admin.id, key]
  );
  res.json({ ok: true });
}));

router.post('/api/admin/settings/test', wrap(requireAdmin, async (_req, res) => {
  const body = (_req.body ?? {}) as Record<string, unknown>;
  const overrides: Partial<AppSettings> = {};
  const keys = [
    'adguardUrl', 'adguardUsername', 'adguardPassword',
    'opnsenseUrl', 'opnsenseUsername', 'opnsensePassword',
  ] as const;
  for (const key of keys) {
    if (typeof body[key] === 'string') overrides[key] = body[key] as string;
  }
  const adguard = new AdGuardClient();
  const opnsense = new OpnsenseClient();
  const [adguardOk, opnsenseOk] = await Promise.all([
    adguard.ping(overrides),
    opnsense.ping(overrides),
  ]);
  res.json({ adguardOk, opnsenseOk });
}));

// ---------- Admin: push desired rules to AdGuard ----------
router.post('/api/admin/sync', wrap(requireAdmin, async (_req, res) => {
  const result = await syncEnforcement();
  if (!result.ok) {
    return res.status(502).json({ ok: false, error: result.error ?? 'AdGuard sync failed' });
  }
  res.json({ ok: true, status: getSyncStatus() });
}));

// ---------- Admin: network status ----------
router.get('/api/admin/network-status', wrap(requireAdmin, async (_req, res) => {
  const adguard = new AdGuardClient();
  const opnsense = new OpnsenseClient();
  const [adguardOk, opnsenseOk] = await Promise.all([adguard.ping(), opnsense.ping()]);

  // Desired rules straight from the DB — same function the sync pushes.
  let desired = null as { rules: string[]; isBlocked: boolean; reason: string } | null;
  try {
    desired = await buildDesiredRules();
  } catch (err) {
    console.error('network-status: buildDesiredRules failed:', err);
  }

  // What AdGuard actually holds right now, so a failed/stale push is visible.
  let liveRules: string[] | null = null;
  let inSync: boolean | null = null;
  if (desired !== null && adguardOk) {
    try {
      liveRules = await adguard.getUserRules();
      const wanted = new Set(desired.rules);
      const live = new Set(liveRules);
      const missing = desired.rules.filter(r => !live.has(r));
      const extra = liveRules.filter(r => !wanted.has(r));
      inSync = missing.length === 0 && extra.length === 0;
    } catch {
      liveRules = null;
      inSync = null;
    }
  }

  // Per-group enforcement state (same logic ruleBuilder uses).
  const groups = await many<{ id: string; name: string; adguard_ctag: string; force_blackout: boolean }>(
    `SELECT id, name, adguard_ctag, force_blackout FROM device_groups ORDER BY name`
  );
  const groupStatus = [];
  for (const g of groups) {
    const redemption = await one<{ package_name: string; ends_at: Date }>(
      `SELECT ap.name AS package_name, r.ends_at
       FROM access_redemptions r
       JOIN access_packages ap ON ap.id = r.package_id
       WHERE r.group_id = $1 AND r.status = 'ACTIVE' AND r.ends_at > now()
       ORDER BY r.ends_at DESC LIMIT 1`,
      [g.id]
    );
    const bypass = await one<{ reason: string; ends_at: Date | null }>(
      `SELECT mb.reason, mb.ends_at
       FROM manual_bypass mb
       WHERE mb.group_id = $1 AND mb.status = 'ACTIVE' AND (mb.ends_at IS NULL OR mb.ends_at > now())
       ORDER BY mb.ends_at DESC NULLS FIRST LIMIT 1`,
      [g.id]
    );
    const blocked = g.force_blackout || (!redemption && !bypass);
    let state: 'blocked' | 'pass' | 'bypass' | 'force';
    let detail: string;
    if (g.force_blackout) {
      state = 'force';
      detail = 'Force blackout override active';
    } else if (redemption) {
      state = 'pass';
      detail = `${redemption.package_name} until ${new Date(redemption.ends_at).toLocaleTimeString()}`;
    } else if (bypass) {
      state = 'bypass';
      detail = bypass.ends_at
        ? `Emergency: ${bypass.reason} until ${new Date(bypass.ends_at).toLocaleTimeString()}`
        : `Emergency: ${bypass.reason} forever`;
    } else {
      state = 'blocked';
      detail = 'No active pass or bypass — blackout';
    }
    groupStatus.push({ id: g.id, name: g.name, ctag: g.adguard_ctag, blocked, state, detail });
  }
  const anyBlocked = groupStatus.some(g => g.blocked);
  const sync = getSyncStatus();

  const activeRedemptions = await many(
    `SELECT r.*, ap.name AS package_name, u.display_name AS user_name
     FROM access_redemptions r
     JOIN access_packages ap ON ap.id = r.package_id
     JOIN users u ON u.id = r.user_id
     WHERE r.status IN ('SCHEDULED','ACTIVE') AND r.ends_at > now()`
  );
  const activeBypasses = await many(
    `SELECT mb.*, u.display_name AS requested_by
     FROM manual_bypass mb JOIN users u ON u.id = mb.requested_by
     WHERE mb.status = 'ACTIVE' AND (mb.ends_at IS NULL OR mb.ends_at > now())
     ORDER BY mb.ends_at DESC NULLS FIRST`
  );

  res.json({
    adguardOk,
    opnsenseOk,
    activeRedemptions,
    activeBypasses,
    enforcement: {
      anyBlocked,
      groupCount: groupStatus.length,
      groups: groupStatus,
      reason: desired?.reason ?? null,
      inSync,
      lastSyncOk: sync.ok,
      lastSyncAt: sync.at,
      lastSyncError: sync.error,
    },
  });
}));

export default router;
