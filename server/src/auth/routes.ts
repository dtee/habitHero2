/**
 * OIDC authentication routes (Backend-for-Frontend):
 *   GET  /auth/login    -> start Authorization Code + PKCE (S256) flow
 *   GET  /auth/callback -> validate state/nonce/PKCE, provision user, create session
 *   GET  /auth/error    -> render a non-redirecting error page with retry button
 *   POST /auth/logout   -> destroy local session and clear cookie
 *
 * Failures never auto-redirect, to avoid redirect loops with Pocket ID.
 */
import crypto from 'crypto';
import express from 'express';
import {
  buildAuthorizationUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  fetchUserInfo,
  getDiscovery,
  getOidcConfig,
  OidcError,
  parseGroups,
  randomToken,
  resolveRole,
  safeReturnTo,
  validateOidcConfig,
  verifyIdToken,
  type OidcClaims,
  type Role,
} from '../services/oidc.js';
import {
  getSessionUser,
  isSecureCookie,
  provisionUser,
  requireAuth,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  type AuthUser,
} from '../services/auth.js';
import { recordLoginSighting } from '../services/deviceDiscovery.js';

const router = express.Router();
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;

interface PendingLogin {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string | null;
  createdAt: number;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderAuthErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Habit Hero</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #111827; }
    .card { max-width: 480px; width: calc(100% - 32px); background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 28px; box-shadow: 0 2px 8px rgba(0,0,0,.04); }
    h1 { font-size: 22px; margin: 0 0 10px; }
    p { color: #4b5563; line-height: 1.55; margin: 0 0 20px; }
    a { display: inline-block; padding: 10px 18px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card" role="alert">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <a href="/auth/login">Try again</a>
  </div>
</body>
</html>`;
}

function sendAuthError(res: express.Response, status: number, title: string, message: string): void {
  res.status(status).type('html').send(renderAuthErrorPage(title, message));
}

function handleAuthError(res: express.Response, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error('OIDC sign-in error:', message);
  if (res.headersSent) return;
  const status = err instanceof OidcError ? err.httpStatus : 500;
  const title = status === 403 ? 'Access denied' : 'Sign-in failed';
  const publicMessage =
    err instanceof OidcError
      ? err.message
      : 'An unexpected error occurred while signing in. Please try again.';
  sendAuthError(res, status, title, publicMessage);
}

function timingSafeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function regenerateSession(req: any): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err: Error | null) => (err ? reject(err) : resolve()));
  });
}

function saveSession(req: any): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save((err: Error | null) => (err ? reject(err) : resolve()));
  });
}

function roleSafeReturnTo(returnTo: string, role: Role): string {
  if (role === 'user' && (returnTo === '/admin' || returnTo.startsWith('/admin/'))) return '/';
  return returnTo;
}

function profileFromClaims(claims: OidcClaims): {
  externalId: string;
  email: string | null;
  displayName: string;
  username: string | null;
} {
  const externalId = claims.sub.trim();
  const email =
    typeof claims.email === 'string' && claims.email.trim() ? claims.email.trim().toLowerCase() : null;
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null;
  const preferred =
    typeof claims.preferred_username === 'string' && claims.preferred_username.trim()
      ? claims.preferred_username.trim()
      : null;
  const rawUsername = preferred ?? (email ? email.split('@')[0] : null);
  const username = rawUsername ? rawUsername.slice(0, 100) : null;
  const displayName = name ?? preferred ?? email ?? `User ${externalId.slice(0, 8)}`;
  return { externalId, email, displayName, username };
}

function clearPendingLogin(req: any): void {
  if (req.session) delete req.session.oidc;
}

router.get('/auth/me', requireAuth, (req: express.Request, res: express.Response) => {
  const user = getSessionUser(req);
  res.json({ user });
});

router.get('/auth/login', async (req: express.Request, res: express.Response) => {
  try {
    const config = getOidcConfig();
    const configErrors = validateOidcConfig(config);
    if (configErrors.length > 0) {
      return sendAuthError(
        res,
        500,
        'Sign-in is not configured',
        `Pocket ID sign-in is not configured correctly. ${configErrors.join(' ')}`
      );
    }

    const existing = getSessionUser(req);
    if (existing) {
      const fallback = existing.role === 'admin' ? '/admin' : '/';
      const pendingReturn = (req.session as any).returnTo;
      delete (req.session as any).returnTo;
      const destination = roleSafeReturnTo(safeReturnTo(pendingReturn, fallback), existing.role);
      return res.redirect(302, destination);
    }

    const discovery = await getDiscovery(config);
    const state = randomToken(32);
    const nonce = randomToken(32);
    const pkce = createPkcePair();
    const queryNext = typeof req.query.next === 'string' ? req.query.next : undefined;
    const pendingReturn =
      safeReturnTo(queryNext, '') || safeReturnTo((req.session as any).returnTo, '');
    const authorizationUrl = buildAuthorizationUrl(config, discovery, {
      state,
      nonce,
      codeChallenge: pkce.codeChallenge,
    });

    (req.session as any).oidc = {
      state,
      nonce,
      codeVerifier: pkce.codeVerifier,
      returnTo: pendingReturn || null,
      createdAt: Date.now(),
    } satisfies PendingLogin;
    delete (req.session as any).returnTo;

    await saveSession(req);
    res.redirect(302, authorizationUrl);
  } catch (err) {
    handleAuthError(res, err);
  }
});

router.get('/auth/callback', async (req: express.Request, res: express.Response) => {
  try {
    const config = getOidcConfig();
    const configErrors = validateOidcConfig(config);
    if (configErrors.length > 0) {
      clearPendingLogin(req);
      return sendAuthError(
        res,
        500,
        'Sign-in is not configured',
        `Pocket ID sign-in is not configured correctly. ${configErrors.join(' ')}`
      );
    }

    if (typeof req.query.error === 'string' && req.query.error) {
      clearPendingLogin(req);
      const description =
        typeof req.query.error_description === 'string' && req.query.error_description
          ? `: ${req.query.error_description.slice(0, 300)}`
          : '';
      return sendAuthError(
        res,
        403,
        'Sign-in was not completed',
        `Pocket ID returned an error (${req.query.error}${description}). Please try again.`
      );
    }

    const pending = (req.session as any).oidc as PendingLogin | undefined;
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const expired = !pending || !pending.createdAt || Date.now() - pending.createdAt > PENDING_LOGIN_TTL_MS;
    if (!pending || expired || !state || !code || !timingSafeEqualString(state, pending.state)) {
      clearPendingLogin(req);
      return sendAuthError(
        res,
        400,
        'Sign-in could not be verified',
        'The login session is missing or expired, or the state value did not match. Please start again.'
      );
    }

    const discovery = await getDiscovery(config);
    const tokens = await exchangeAuthorizationCode({
      config,
      discovery,
      code,
      codeVerifier: pending.codeVerifier,
    });
    const claims = await verifyIdToken(tokens.id_token, {
      config,
      discovery,
      expectedNonce: pending.nonce,
    });

    let groups = claims.groups;
    if (parseGroups(groups).length === 0 && tokens.access_token && discovery.userinfo_endpoint) {
      try {
        const userInfo = await fetchUserInfo(discovery, tokens.access_token);
        if (userInfo.groups !== undefined) groups = userInfo.groups;
      } catch (err) {
        console.warn('OIDC UserInfo lookup failed:', (err as Error).message);
      }
    }

    const role = resolveRole(groups, config);
    if (!role) {
      clearPendingLogin(req);
      return sendAuthError(
        res,
        403,
        'Access denied',
        `Your Pocket ID account is not a member of the "${config.adminGroup}" or "${config.userGroup}" group. Ask an administrator to add you to a group, then try again.`
      );
    }

    const profile = profileFromClaims(claims);
    const user: AuthUser = await provisionUser({ ...profile, role });

    const returnTo = pending.returnTo;
    await regenerateSession(req);
    delete (req.session as any).oidc;
    delete (req.session as any).returnTo;
    (req.session as any).user = user;
    req.session.cookie.maxAge = SESSION_MAX_AGE_MS;
    await saveSession(req);

    // Best-effort device capture: records the login IP and, for a first-time
    // internal LAN IP, schedules OPNsense MAC lookup + device registration in
    // the background. Never delays or blocks the login response.
    await recordLoginSighting(
      { id: user.id, displayName: user.displayName },
      req.ip ?? req.socket?.remoteAddress ?? null
    ).catch(() => undefined);

    const fallback = role === 'admin' ? '/admin' : '/';
    const destination = roleSafeReturnTo(safeReturnTo(returnTo, fallback), role);
    res.redirect(302, destination);
  } catch (err) {
    clearPendingLogin(req);
    handleAuthError(res, err);
  }
});

router.get('/auth/error', (req: express.Request, res: express.Response) => {
  const errorCode = typeof req.query.error === 'string' ? req.query.error : '';
  const messages: Record<string, string> = {
    access_denied: 'Pocket ID sign-in was cancelled or access was denied.',
    invalid_state: 'The login session expired or could not be verified. Please start again.',
    invalid_nonce: 'The login response could not be verified. Please start again.',
    server_error: 'Pocket ID could not complete the sign-in. Please try again.',
  };
  const message =
    messages[errorCode] ||
    'Pocket ID sign-in did not complete. Please try again. You can retry with the button below.';
  sendAuthError(res, 400, 'Sign-in failed', message);
});

router.post('/auth/logout', (req: express.Request, res: express.Response) => {
  const clearCookie = () => {
    res.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureCookie(),
    });
    res.json({ ok: true });
  };
  if (!req.session) return clearCookie();
  req.session.destroy((err: Error | null) => {
    if (err) console.warn('OIDC logout: failed to destroy session:', err.message);
    clearCookie();
  });
});

export default router;
