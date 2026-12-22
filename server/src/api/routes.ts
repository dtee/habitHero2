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
import { providerAdapters } from '../crawlers/registry.js';
import { syncEnforcement, getSyncStatus } from '../enforcement/sync.js';
import { syncDevicesToAdGuard, getDeviceSyncStatus } from '../enforcement/deviceSync.js';
import { buildDesiredRules, rulesBlockClient } from '../enforcement/ruleBuilder.js';
import { formatForeverMarker, parseForeverMarkers } from '../enforcement/foreverMarkers.js';
import {
  DeviceServiceError,
  type DeviceInput,
  createDevice,
  updateDevice,
  deleteDevice,
  refreshMissingDeviceMacs,
} from '../services/devices.js';
import { checkDevices } from '../services/deviceCheck.js';
import { syncMacsFromOpnsense } from '../services/opnsenseIdentitySync.js';
import { syncDeviceStatesFromAdGuard } from '../services/deviceStateSync.js';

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

// ---------- Linked-account helpers shared by self-service and admin routes ----------

interface RouteResult {
  status: number;
  body: unknown;
}

const ACCOUNT_COLUMNS =
  'id, user_id, provider, label, identifier, secret_encrypted, is_active, created_at, updated_at';

async function createLinkedAccount(
  actorId: string,
  userId: string,
  rawBody: unknown
): Promise<RouteResult> {
  const { provider: rawProvider, label: rawLabel, identifier: rawIdentifier, secret: rawSecret } =
    (rawBody ?? {}) as Record<string, unknown>;
  const provider = normalizeProvider(rawProvider);
  if (!provider) {
    return { status: 400, body: { error: 'provider must be a lowercase slug (a-z, 0-9, _, -)' } };
  }
  const identifier = normalizeIdentifier(provider, rawIdentifier);
  if (!identifier) {
    return { status: 400, body: { error: `identifier is invalid for provider ${provider}` } };
  }
  const label = normalizeLabel(rawLabel);
  const secretResult = normalizeSecretForProvider(provider, rawSecret);
  if (secretResult.error) return { status: 400, body: { error: secretResult.error } };
  const user = await one<{ id: string }>(`SELECT id FROM users WHERE id = $1`, [userId]);
  if (!user) return { status: 404, body: { error: 'user not found' } };
  try {
    const account = await one<UserAccountRow>(
      `INSERT INTO user_accounts (user_id, provider, label, identifier, secret_encrypted, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       RETURNING ${ACCOUNT_COLUMNS}`,
      [userId, provider, label, identifier, secretResult.value ? encryptSecret(secretResult.value) : null]
    );
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'USER_ACCOUNT_CREATED', $2, $3)`,
      [actorId, account!.id, JSON.stringify({ provider, identifier })]
    );
    return { status: 200, body: { ok: true, account: sanitizeAccount(account!) } };
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      return { status: 409, body: { error: 'this account is already linked to the user' } };
    }
    throw err;
  }
}

async function updateLinkedAccount(
  actorId: string,
  userId: string,
  accountId: string,
  rawBody: unknown
): Promise<RouteResult> {
  const existing = await one<UserAccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM user_accounts WHERE id = $1 AND user_id = $2`,
    [accountId, userId]
  );
  if (!existing) return { status: 404, body: { error: 'account not found' } };

  const body = (rawBody ?? {}) as Record<string, unknown>;
  const provider = body.provider !== undefined ? normalizeProvider(body.provider) : existing.provider;
  if (!provider) {
    return { status: 400, body: { error: 'provider must be a lowercase slug (a-z, 0-9, _, -)' } };
  }
  const identifier =
    body.identifier !== undefined
      ? normalizeIdentifier(provider, body.identifier)
      : normalizeIdentifier(provider, existing.identifier);
  if (!identifier) {
    return { status: 400, body: { error: `identifier is invalid for provider ${provider}` } };
  }
  const label = body.label !== undefined ? normalizeLabel(body.label) : existing.label;
  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : existing.is_active;

  let secretEncrypted = existing.secret_encrypted;
  if (body.clearSecret === true) {
    secretEncrypted = null;
  } else if (body.secret !== undefined && String(body.secret ?? '').trim() !== '') {
    const secretResult = normalizeSecretForProvider(provider, body.secret);
    if (secretResult.error) return { status: 400, body: { error: secretResult.error } };
    secretEncrypted = secretResult.value ? encryptSecret(secretResult.value) : null;
  }

  try {
    const updated = await one<UserAccountRow>(
      `UPDATE user_accounts
       SET provider = $1, label = $2, identifier = $3, secret_encrypted = $4,
           is_active = $5, updated_at = now()
       WHERE id = $6 AND user_id = $7
       RETURNING ${ACCOUNT_COLUMNS}`,
      [provider, label, identifier, secretEncrypted, isActive, accountId, userId]
    );
    if (!updated) return { status: 404, body: { error: 'account not found' } };
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'USER_ACCOUNT_UPDATED', $2, $3)`,
      [actorId, accountId, JSON.stringify({ provider, identifier, isActive })]
    );
    return { status: 200, body: { ok: true, account: sanitizeAccount(updated) } };
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      return { status: 409, body: { error: 'this account is already linked to the user' } };
    }
    throw err;
  }
}

async function deleteLinkedAccount(
  actorId: string,
  userId: string,
  accountId: string
): Promise<RouteResult> {
  const deleted = await one<{ id: string; provider: string; identifier: string }>(
    `DELETE FROM user_accounts WHERE id = $1 AND user_id = $2
     RETURNING id, provider, identifier`,
    [accountId, userId]
  );
  if (!deleted) return { status: 404, body: { error: 'account not found' } };
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'USER_ACCOUNT_DELETED', $2, $3)`,
    [actorId, accountId, JSON.stringify({ provider: deleted.provider, identifier: deleted.identifier })]
  );
  return { status: 200, body: { ok: true } };
}

async function syncLinkedAccount(
  actorId: string,
  userId: string,
  accountId: string
): Promise<RouteResult> {
  const account = await one<UserAccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM user_accounts WHERE id = $1 AND user_id = $2`,
    [accountId, userId]
  );
  if (!account) return { status: 404, body: { error: 'account not found' } };
  if (!account.is_active) {
    return { status: 409, body: { error: 'account is inactive — activate it before syncing' } };
  }
  const run = await runAutoCheck(userId, 'ACCOUNT_SYNC', undefined, { accountId });
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'ACCOUNT_SYNCED', $2, $3)`,
    [
      actorId,
      accountId,
      JSON.stringify({ provider: account.provider, status: run.status, credits: run.creditsAwarded }),
    ]
  );
  return { status: 200, body: run };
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
     WHERE mb.status = 'ACTIVE' AND (mb.ends_at IS NULL OR mb.ends_at > now())
       AND (
         mb.user_id = $1
         OR mb.device_id IN (SELECT id FROM devices WHERE user_id = $1)
         OR mb.group_id IN (SELECT DISTINCT group_id FROM devices WHERE user_id = $1)
       )
     ORDER BY mb.ends_at DESC NULLS FIRST LIMIT 1`,
    [user.id]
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
  let result: { credits: number; capped: boolean; bonusApplied: boolean; bonusMultiplier: number };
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
  res.json({
    submissionId: sub.rows[0].id,
    credits: result.credits,
    capped: result.capped,
    bonusApplied: result.bonusApplied,
    bonusMultiplier: result.bonusMultiplier,
  });
}));

// ---------- Kid: auto-check trigger ----------
router.post('/api/automation/run', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const run = await runAutoCheck(user.id, 'KID_BUTTON');
  res.json(run);
}));

// ---------- Linked accounts: provider metadata + self-service ----------
// Available to every signed-in user (admin and standard user alike). Each
// standard user only ever sees and edits their own rows.
router.get('/api/providers', wrap(requireAuth, async (_req, res) => {
  res.json({
    providers: providerAdapters.map((a) => ({
      id: a.provider,
      label: a.label,
      identifierHint: a.identifierHint ?? 'Profile URL or username',
      requiresSecret: Boolean(a.requiresSecret),
    })),
  });
}));

router.get('/api/accounts', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const rows = await many<UserAccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM user_accounts WHERE user_id = $1 ORDER BY provider, created_at`,
    [user.id]
  );
  res.json({ accounts: rows.map(sanitizeAccount) });
}));

router.post('/api/accounts', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const result = await createLinkedAccount(user.id, user.id, req.body);
  res.status(result.status).json(result.body);
}));

router.patch('/api/accounts/:accountId', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const { accountId } = req.params as { accountId: string };
  const result = await updateLinkedAccount(user.id, user.id, accountId, req.body);
  res.status(result.status).json(result.body);
}));

router.delete('/api/accounts/:accountId', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const { accountId } = req.params as { accountId: string };
  const result = await deleteLinkedAccount(user.id, user.id, accountId);
  res.status(result.status).json(result.body);
}));

router.post('/api/accounts/:accountId/sync', wrap(requireAuth, async (req, res) => {
  const user = (req.session as any).user;
  const { accountId } = req.params as { accountId: string };
  const result = await syncLinkedAccount(user.id, user.id, accountId);
  res.status(result.status).json(result.body);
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
     WHERE d.is_active = true
     ORDER BY (d.user_id = $1) DESC, dg.name
     LIMIT 1`,
    [user.id]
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
  const { groupId, userId, deviceId, minutes: rawMinutes, forever: rawForever, reason } = req.body ?? {};
  const forever = rawForever === true || rawMinutes === null || rawMinutes === 'forever';
  const minutes = forever ? null : Number(rawMinutes);
  const targets = [groupId, userId, deviceId].filter((v) => typeof v === 'string' && v.length > 0);
  if (targets.length !== 1) {
    return res.status(400).json({ error: 'exactly one of groupId, userId, or deviceId is required' });
  }
  if (!forever && (!Number.isFinite(minutes) || (minutes as number) <= 0)) {
    return res.status(400).json({ error: 'positive minutes (or forever) required' });
  }
  const reasonText =
    typeof reason === 'string' && reason.trim() ? reason.trim() : 'Manual unblock';
  let targetType: 'group' | 'user' | 'device';
  let targetId: string;
  let groupName: string | null = null;
  let userName: string | null = null;
  let deviceName: string | null = null;
  if (groupId) {
    const group = await one<{ id: string; name: string }>(
      `SELECT id, name FROM device_groups WHERE id = $1`,
      [groupId]
    );
    if (!group) return res.status(404).json({ error: 'group not found' });
    targetType = 'group';
    targetId = group.id;
    groupName = group.name;
  } else if (userId) {
    const user = await one<{ id: string; display_name: string }>(
      `SELECT id, display_name FROM users WHERE id = $1`,
      [userId]
    );
    if (!user) return res.status(404).json({ error: 'user not found' });
    targetType = 'user';
    targetId = user.id;
    userName = user.display_name;
  } else {
    const device = await one<{ id: string; name: string }>(
      `SELECT id, name FROM devices WHERE id = $1`,
      [deviceId]
    );
    if (!device) return res.status(404).json({ error: 'device not found' });
    targetType = 'device';
    targetId = device.id;
    deviceName = device.name;
  }

  const endsAt = forever ? null : new Date(Date.now() + (minutes as number) * 60_000);
  // Creating a bypass clears the force-block on the same target only. An
  // individually force-blocked device stays blocked during a user-level bypass.
  let bypass;
  if (targetType === 'group') {
    await query(`UPDATE device_groups SET force_blackout = false WHERE id = $1`, [targetId]);
    bypass = await query<{ id: string }>(
      `INSERT INTO manual_bypass (group_id, requested_by, reason, starts_at, ends_at, status)
       VALUES ($1, $2, $3, now(), $4, 'ACTIVE') RETURNING id`,
      [targetId, admin.id, reasonText, endsAt]
    );
  } else if (targetType === 'user') {
    await query(`UPDATE users SET force_blackout = false WHERE id = $1`, [targetId]);
    bypass = await query<{ id: string }>(
      `INSERT INTO manual_bypass (user_id, requested_by, reason, starts_at, ends_at, status)
       VALUES ($1, $2, $3, now(), $4, 'ACTIVE') RETURNING id`,
      [targetId, admin.id, reasonText, endsAt]
    );
  } else {
    await query(`UPDATE devices SET force_blackout = false, updated_at = now() WHERE id = $1`, [targetId]);
    bypass = await query<{ id: string }>(
      `INSERT INTO manual_bypass (device_id, requested_by, reason, starts_at, ends_at, status)
       VALUES ($1, $2, $3, now(), $4, 'ACTIVE') RETURNING id`,
      [targetId, admin.id, reasonText, endsAt]
    );
  }

  // Forever unblock: write a marker into AdGuard's user rules so every Habit
  // Hero instance sharing this AdGuard knows the device is intentionally
  // unblocked and must not auto-reblock it. The marker is a `!` comment line;
  // force-blackout (a UI Block) still wins and removes it on the next sync.
  let markerClientNames: string[] = [];
  if (forever) {
    const clients = await many<{ adguard_client_name: string }>(
      targetType === 'device'
        ? `SELECT adguard_client_name FROM devices WHERE id = $1`
        : targetType === 'user'
          ? `SELECT adguard_client_name FROM devices WHERE user_id = $1`
          : `SELECT adguard_client_name FROM devices WHERE group_id = $1`,
      [targetId]
    );
    markerClientNames = clients.map((c) => c.adguard_client_name);
  }

  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'BYPASS_CREATED', $2, $3)`,
    [
      admin.id,
      bypass.rows[0].id,
      JSON.stringify({ minutes, forever, reason: reasonText, targetType, targetId, groupName, userName, deviceName }),
    ]
  );
  await syncEnforcement({ markerClientNames });
  res.json({
    ok: true,
    bypassId: bypass.rows[0].id,
    endsAt,
    forever,
    reason: reasonText,
    targetType,
    groupId: targetType === 'group' ? targetId : undefined,
    userId: targetType === 'user' ? targetId : undefined,
    deviceId: targetType === 'device' ? targetId : undefined,
    targetName: groupName ?? userName ?? deviceName,
  });
}));

// ---------- Admin: force blackout (kill-switch, spec.md §3.B.1) ----------
// Overrides passes AND bypasses: pushes the catch-all block rule(s) regardless
// of active redemptions. Targets all groups (legacy), one group, one user
// (all their devices), or one device. Turning blackout ON also removes any
// forever-unblock marker for the targeted clients, so the UI-driven block wins
// over the marker (see enforcement/foreverMarkers.ts).
router.post('/api/admin/force-blackout', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { groupId, userId, deviceId, enabled } = req.body ?? {};
  const on = enabled ?? true; // default: turn blackout ON
  const targets = [groupId, userId, deviceId].filter((v) => typeof v === 'string' && v.length > 0);
  if (targets.length > 1) {
    return res.status(400).json({ error: 'only one of groupId, userId, or deviceId may be given' });
  }

  // Managed client names to clear forever-unblock markers for (only when
  // turning blackout ON). Empty when blackout is being turned OFF.
  const dropMarkerClientNames: string[] = [];
  if (on) {
    const clientRows = await many<{ adguard_client_name: string }>(
      !groupId && !userId && !deviceId
        ? `SELECT adguard_client_name FROM devices WHERE is_active = true`
        : groupId
          ? `SELECT adguard_client_name FROM devices WHERE group_id = $1 AND is_active = true`
          : userId
            ? `SELECT adguard_client_name FROM devices WHERE user_id = $1 AND is_active = true`
            : `SELECT adguard_client_name FROM devices WHERE id = $1 AND is_active = true`,
      !groupId && !userId && !deviceId ? [] : [groupId ?? userId ?? deviceId]
    );
    dropMarkerClientNames.push(...clientRows.map((c) => c.adguard_client_name));
  }

  if (!groupId && !userId && !deviceId) {
    const groups = await many<{ id: string; name: string }>(`SELECT id, name FROM device_groups ORDER BY name`);
    if (groups.length === 0) return res.status(500).json({ error: 'no device groups configured' });
    // No target: apply to ALL groups (household-wide kill-switch)
    await query(`UPDATE device_groups SET force_blackout = $1`, [on]);
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'FORCE_BLACKOUT', 'all', $2)`,
      [admin.id, JSON.stringify({ enabled: on })]
    );
    await syncEnforcement({ dropMarkerClientNames });
    return res.json({ ok: true, scope: 'all', enabled: on, groups: groups.map((g) => g.name) });
  }

  if (groupId) {
    const g = await one<{ id: string; name: string }>(`SELECT id, name FROM device_groups WHERE id = $1`, [groupId]);
    if (!g) return res.status(404).json({ error: 'group not found' });
    await query(`UPDATE device_groups SET force_blackout = $1 WHERE id = $2`, [on, g.id]);
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'FORCE_BLACKOUT', $2, $3)`,
      [admin.id, g.id, JSON.stringify({ enabled: on, targetType: 'group', groupName: g.name })]
    );
    await syncEnforcement({ dropMarkerClientNames });
    return res.json({ ok: true, groupId: g.id, groupName: g.name, enabled: on, targetType: 'group' });
  }

  if (userId) {
    const u = await one<{ id: string; display_name: string }>(
      `SELECT id, display_name FROM users WHERE id = $1`,
      [userId]
    );
    if (!u) return res.status(404).json({ error: 'user not found' });
    await query(`UPDATE users SET force_blackout = $1 WHERE id = $2`, [on, u.id]);
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'FORCE_BLACKOUT', $2, $3)`,
      [admin.id, u.id, JSON.stringify({ enabled: on, targetType: 'user', userName: u.display_name })]
    );
    await syncEnforcement({ dropMarkerClientNames });
    return res.json({ ok: true, userId: u.id, userName: u.display_name, enabled: on, targetType: 'user' });
  }

  const d = await one<{ id: string; name: string }>(`SELECT id, name FROM devices WHERE id = $1`, [deviceId]);
  if (!d) return res.status(404).json({ error: 'device not found' });
  await query(`UPDATE devices SET force_blackout = $1, updated_at = now() WHERE id = $2`, [on, d.id]);
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json) VALUES ($1, 'FORCE_BLACKOUT', $2, $3)`,
    [admin.id, d.id, JSON.stringify({ enabled: on, targetType: 'device', deviceName: d.name })]
  );
  await syncEnforcement({ dropMarkerClientNames });
  res.json({ ok: true, deviceId: d.id, deviceName: d.name, enabled: on, targetType: 'device' });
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
  const { name, unitLabel, creditPerUnit, dailyCapUnits, verificationMode, automationKey, autoApprove, bonusWindowStart, bonusWindowEnd, bonusMultiplier } = req.body ?? {};
  if (!name || !unitLabel || !creditPerUnit || !verificationMode) {
    return res.status(400).json({ error: 'name, unitLabel, creditPerUnit, verificationMode required' });
  }

  // Early-bird bonus validation: HH:MM[:SS] times or null; multiplier >= 1.
  const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
  const normalizeTime = (raw: unknown): string | null => {
    if (raw === undefined || raw === null || raw === '') return null;
    const s = String(raw).trim();
    if (!TIME_RE.test(s)) return null;
    const [h, m, sec] = s.split(':');
    return `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${(sec ?? '00').padStart(2, '0')}`;
  };
  const start = normalizeTime(bonusWindowStart);
  const end = normalizeTime(bonusWindowEnd);
  if ((bonusWindowStart !== undefined && bonusWindowStart !== null && bonusWindowStart !== '') && start === null) {
    return res.status(400).json({ error: 'bonusWindowStart must be HH:MM or HH:MM:SS' });
  }
  if ((bonusWindowEnd !== undefined && bonusWindowEnd !== null && bonusWindowEnd !== '') && end === null) {
    return res.status(400).json({ error: 'bonusWindowEnd must be HH:MM or HH:MM:SS' });
  }
  let multiplier = 1;
  if (bonusMultiplier !== undefined && bonusMultiplier !== null && bonusMultiplier !== '') {
    const m = Number(bonusMultiplier);
    if (!Number.isFinite(m) || m < 1) {
      return res.status(400).json({ error: 'bonusMultiplier must be a number >= 1' });
    }
    multiplier = Math.min(99, Math.max(1, m));
  }

  await query(
    `INSERT INTO work_types (name, unit_label, credit_per_unit, daily_cap_units, verification_mode, automation_key, auto_approve, bonus_window_start, bonus_window_end, bonus_multiplier)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (name) DO UPDATE SET
       credit_per_unit = EXCLUDED.credit_per_unit,
       daily_cap_units = EXCLUDED.daily_cap_units,
       auto_approve = EXCLUDED.auto_approve,
       bonus_window_start = EXCLUDED.bonus_window_start,
       bonus_window_end = EXCLUDED.bonus_window_end,
       bonus_multiplier = EXCLUDED.bonus_multiplier`,
    [name, unitLabel, Number(creditPerUnit), dailyCapUnits ? Number(dailyCapUnits) : null, verificationMode, automationKey ?? null, autoApprove ?? false, start, end, multiplier]
  );
  await query(
    `INSERT INTO audit_logs (actor_id, action, target) VALUES ($1, 'WORK_TYPE_UPDATED', $2)`,
    [(req.session as any).user.id, name]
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

function sendDeviceServiceError(res: express.Response, err: unknown): boolean {
  if (err instanceof DeviceServiceError) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  return false;
}

router.get('/api/admin/devices', wrap(requireAdmin, async (_req, res) => {
  const devices = await many(
    `SELECT d.id, d.group_id, dg.name AS group_name, d.user_id, d.name,
            u.display_name AS owner_name, u.username AS owner_username,
            d.mac_address, host(d.ip_address) AS ip_address, d.adguard_client_name,
            d.adguard_state, d.adguard_state_synced_at,
            d.force_blackout, d.is_active, d.last_seen_at, d.created_at, d.updated_at
     FROM devices d
     JOIN device_groups dg ON dg.id = d.group_id
     LEFT JOIN users u ON u.id = d.user_id
     ORDER BY u.display_name NULLS LAST, dg.name, d.name`
  );
  const users = await many(
    `SELECT id, display_name, username, role, force_blackout FROM users ORDER BY role DESC, display_name`
  );
  const groups = await many(
    `SELECT id, name, force_blackout FROM device_groups ORDER BY name`
  );
  const externalIps = await many(
    `SELECT user_id, host(ip_address) AS ip_address, first_seen_at, last_seen_at, seen_count
     FROM device_sightings
     WHERE ip_scope = 'external'
     ORDER BY user_id, last_seen_at DESC`
  );
  res.json({ devices, users, groups, externalIps, deviceSync: getDeviceSyncStatus() });
}));

router.post('/api/admin/devices', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const body = req.body ?? {};
  try {
    const result = await createDevice(admin.id, {
      userId: body.userId ?? null,
      groupId: body.groupId,
      name: body.name,
      macAddress: body.macAddress ?? body.mac ?? null,
      ipAddress: body.ipAddress ?? body.ip ?? null,
      isActive: body.isActive,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (!sendDeviceServiceError(res, err)) throw err;
  }
}));

router.patch('/api/admin/devices/:id', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id } = req.params as { id: string };
  const body = req.body ?? {};
  const input: DeviceInput = {};
  if (body.userId !== undefined) input.userId = body.userId;
  if (body.groupId !== undefined) input.groupId = body.groupId;
  if (body.name !== undefined) input.name = body.name;
  if (body.macAddress !== undefined || body.mac !== undefined) {
    input.macAddress = body.macAddress !== undefined ? body.macAddress : body.mac;
  }
  if (body.ipAddress !== undefined || body.ip !== undefined) {
    input.ipAddress = body.ipAddress !== undefined ? body.ipAddress : body.ip;
  }
  if (body.isActive !== undefined) input.isActive = body.isActive;
  try {
    const result = await updateDevice(admin.id, id, input);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (!sendDeviceServiceError(res, err)) throw err;
  }
}));

router.delete('/api/admin/devices/:id', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id } = req.params as { id: string };
  try {
    const result = await deleteDevice(admin.id, id);
    res.json(result);
  } catch (err) {
    if (!sendDeviceServiceError(res, err)) throw err;
  }
}));

// Read-only comparison of Habit Hero devices vs AdGuard clients/rules and
// OPNsense ARP. Never mutates state.
router.get('/api/admin/devices/check', wrap(requireAdmin, async (_req, res) => {
  const report = await checkDevices();
  res.json(report);
}));

// Forced device reconciliation: fill missing MACs from OPNsense, sync managed
// AdGuard clients, then push/verify rules.
router.post('/api/admin/devices/sync', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const macBackfill = await refreshMissingDeviceMacs();
  const sync = await syncDevicesToAdGuard({ force: true, actorId: admin.id });
  if (!sync.ok) {
    return res.status(502).json({
      ok: false,
      error: sync.error ?? 'Device sync failed',
      sync,
      macBackfill,
    });
  }
  const check = await checkDevices();
  res.json({ ok: true, sync, macBackfill, check });
}));

// Pull OPNsense ARP/static-lease identity mappings into Habit Hero devices
// (MAC from IP, IP from MAC), then sync changed clients/rules to AdGuard.
router.post('/api/admin/devices/sync-mac', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const result = await syncMacsFromOpnsense(admin.id);
  if (!result.ok) {
    return res.status(502).json({ ok: false, error: result.error ?? 'OPNsense sync failed' });
  }
  res.json(result);
}));

// Read live AdGuard filtering rules and persist each device's
// Unlocked/Blocked state from its $client catch-all block rule.
router.post('/api/admin/devices/sync-state', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const result = await syncDeviceStatesFromAdGuard(admin.id);
  if (!result.ok) {
    return res.status(502).json({ ok: false, error: result.error ?? 'AdGuard rules unavailable' });
  }
  res.json(result);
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
  const result = await createLinkedAccount(admin.id, id, req.body);
  res.status(result.status).json(result.body);
}));

router.patch('/api/admin/users/:id/accounts/:accountId', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id, accountId } = req.params as { id: string; accountId: string };
  const result = await updateLinkedAccount(admin.id, id, accountId, req.body);
  res.status(result.status).json(result.body);
}));

router.delete('/api/admin/users/:id/accounts/:accountId', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id, accountId } = req.params as { id: string; accountId: string };
  const result = await deleteLinkedAccount(admin.id, id, accountId);
  res.status(result.status).json(result.body);
}));

router.post('/api/admin/users/:id/accounts/:accountId/sync', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const { id, accountId } = req.params as { id: string; accountId: string };
  const result = await syncLinkedAccount(admin.id, id, accountId);
  res.status(result.status).json(result.body);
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
    enforcementCadenceMinutes: s.enforcementCadenceMinutes,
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
router.post('/api/admin/sync', wrap(requireAdmin, async (req, res) => {
  const admin = (req.session as any).user;
  const result = await syncDevicesToAdGuard({ force: true, actorId: admin.id });
  if (!result.ok) {
    return res.status(502).json({
      ok: false,
      error: result.error ?? 'AdGuard sync failed',
      deviceSync: result,
    });
  }
  res.json({
    ok: true,
    status: getSyncStatus(),
    skipped: result.skipped ?? false,
    deviceSync: result,
    deviceSyncStatus: getDeviceSyncStatus(),
  });
}));

// ---------- Admin: network status ----------
router.get('/api/admin/network-status', wrap(requireAdmin, async (_req, res) => {
  const adguard = new AdGuardClient();
  const opnsense = new OpnsenseClient();
  const [adguardOk, opnsenseOk] = await Promise.all([adguard.ping(), opnsense.ping()]);

  // Desired rules straight from the DB — same function the sync pushes.
  let desired = null as Awaited<ReturnType<typeof buildDesiredRules>> | null;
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
      // Compare against the rule set the sync would actually push, honoring
      // forever-unblock markers, so a marker-held client is not falsely
      // reported as "out of sync".
      const wanted = new Set(desired.rules);
      const live = new Set(liveRules);
      const missing = desired.rules.filter(r => !live.has(r));
      const extra = liveRules.filter(r => !wanted.has(r) && !parseForeverMarkers([r]).size);
      inSync = missing.length === 0 && extra.length === 0;
    } catch {
      liveRules = null;
      inSync = null;
    }
  }

  const activeRedemptions = await many(
    `SELECT r.*, ap.name AS package_name, u.display_name AS user_name
     FROM access_redemptions r
     JOIN access_packages ap ON ap.id = r.package_id
     JOIN users u ON u.id = r.user_id
     WHERE r.status IN ('SCHEDULED','ACTIVE') AND r.ends_at > now()
     ORDER BY r.ends_at DESC`
  );
  const activeBypasses = await many(
    `SELECT mb.*, u.display_name AS requested_by,
            tu.display_name AS target_user_name,
            td.name AS target_device_name,
            dg.name AS target_group_name
     FROM manual_bypass mb
     JOIN users u ON u.id = mb.requested_by
     LEFT JOIN users tu ON tu.id = mb.user_id
     LEFT JOIN devices td ON td.id = mb.device_id
     LEFT JOIN device_groups dg ON dg.id = mb.group_id
     WHERE mb.status = 'ACTIVE' AND (mb.ends_at IS NULL OR mb.ends_at > now())
     ORDER BY mb.ends_at DESC NULLS FIRST`
  );
  const sync = getSyncStatus();
  const users = await many<{
    id: string;
    display_name: string;
    username: string | null;
    force_blackout: boolean;
  }>(`SELECT id, display_name, username, force_blackout FROM users ORDER BY display_name`);
  const userById = new Map(users.map((u) => [u.id, u]));

  const redemptionByUser = new Map<string, any>();
  for (const r of activeRedemptions as any[]) {
    if (!redemptionByUser.has(r.user_id)) redemptionByUser.set(r.user_id, r);
  }
  const bypassByDevice = new Map<string, any>();
  const bypassByUser = new Map<string, any>();
  const bypassByGroup = new Map<string, any>();
  for (const b of activeBypasses as any[]) {
    if (b.device_id && !bypassByDevice.has(b.device_id)) bypassByDevice.set(b.device_id, b);
    if (b.user_id && !bypassByUser.has(b.user_id)) bypassByUser.set(b.user_id, b);
    if (b.group_id && !bypassByGroup.has(b.group_id)) bypassByGroup.set(b.group_id, b);
  }
  const describeBypass = (b: any): string => {
    if (!b) return 'Emergency bypass active';
    return b.ends_at
      ? `Emergency: ${b.reason} until ${new Date(b.ends_at).toLocaleTimeString()}`
      : `Emergency: ${b.reason} forever`;
  };

  const deviceStatuses = (desired?.devices ?? []).map((d) => {
    const desiredBlocked = d.blocked;
    // What AdGuard actually holds right now (when reachable), not just what
    // this server's DB wants. Two instances sharing one AdGuard can drift.
    const actualBlocked =
      d.eligible && liveRules !== null ? rulesBlockClient(liveRules, d.clientName) : null;
    const blocked = actualBlocked !== null ? actualBlocked : desiredBlocked;
    let detail = d.reason;
    if (d.kind === 'force_device') detail = 'Device force-block active';
    else if (d.kind === 'force_user') detail = 'User force-block active (all devices)';
    else if (d.kind === 'force_group') detail = 'Group force-blackout override active';
    else if (d.kind === 'device_bypass') detail = describeBypass(bypassByDevice.get(d.deviceId));
    else if (d.kind === 'user_bypass') detail = describeBypass(d.ownerUserId ? bypassByUser.get(d.ownerUserId) : null);
    else if (d.kind === 'group_bypass') detail = describeBypass(bypassByGroup.get(d.groupId));
    else if (d.kind === 'redemption') {
      const r = d.ownerUserId ? redemptionByUser.get(d.ownerUserId) : null;
      detail = r
        ? `${r.package_name} until ${new Date(r.ends_at).toLocaleTimeString()}`
        : 'Active redemption (pass)';
    } else if (d.kind === 'unconfigured') {
      detail = 'No internal IP or MAC — no AdGuard client';
    }
    // A forever-unblock marker intentionally suppresses the block rule in
    // AdGuard. That is not drift, so do not flag it as out of sync.
    const markerHeld =
      liveRules !== null && parseForeverMarkers(liveRules).has(d.clientName);
    const drift =
      actualBlocked !== null && actualBlocked !== desiredBlocked && !markerHeld;
    if (drift) {
      detail = `${detail} — AdGuard is currently ${
        actualBlocked ? 'blocking' : 'unlocked'
      } (out of sync; press Sync to AdGuard Now)`;
    }
    let state: 'blocked' | 'pass' | 'bypass' | 'force' | 'unconfigured';
    if (d.kind === 'unconfigured') state = 'unconfigured';
    else if (d.kind.startsWith('force')) state = 'force';
    else if (d.kind.includes('bypass')) state = 'bypass';
    else if (d.kind === 'redemption') state = 'pass';
    else state = 'blocked';
    return {
      id: d.deviceId,
      deviceId: d.deviceId,
      name: d.deviceName,
      clientName: d.clientName,
      groupId: d.groupId,
      groupName: d.groupName,
      ownerUserId: d.ownerUserId,
      ownerName: d.ownerUserId ? userById.get(d.ownerUserId)?.display_name ?? null : null,
      blocked,
      desiredBlocked,
      actualBlocked,
      state,
      kind: d.kind,
      detail,
    };
  });

  const userGroups = new Map<
    string,
    {
      id: string | null;
      name: string;
      forceBlackout: boolean;
      devices: typeof deviceStatuses;
      anyBlocked: boolean;
      desiredAnyBlocked: boolean;
    }
  >();
  for (const d of deviceStatuses) {
    const key = d.ownerUserId ?? '__unassigned__';
    let group = userGroups.get(key);
    if (!group) {
      const u = d.ownerUserId ? userById.get(d.ownerUserId) : undefined;
      group = {
        id: d.ownerUserId,
        name: u?.display_name ?? 'Unassigned devices',
        forceBlackout: u?.force_blackout ?? false,
        devices: [],
        anyBlocked: false,
        desiredAnyBlocked: false,
      };
      userGroups.set(key, group);
    }
    group.devices.push(d);
  }
  const userGroupList = [...userGroups.values()].map((u) => ({
    ...u,
    anyBlocked: u.devices.some((d) => d.blocked),
    desiredAnyBlocked: u.devices.some((d) => d.desiredBlocked),
  }));
  const anyBlocked = deviceStatuses.some((d) => d.blocked);
  const desiredAnyBlocked = deviceStatuses.some((d) => d.desiredBlocked);

  res.json({
    adguardOk,
    opnsenseOk,
    activeRedemptions,
    activeBypasses,
    deviceSync: getDeviceSyncStatus(),
    enforcement: {
      anyBlocked,
      desiredAnyBlocked,
      deviceCount: deviceStatuses.length,
      userCount: userGroupList.length,
      users: userGroupList,
      devices: deviceStatuses,
      reason: desired?.reason ?? null,
      inSync,
      lastSyncOk: sync.ok,
      lastSyncAt: sync.at,
      lastSyncError: sync.error,
    },
  });
}));

export default router;
