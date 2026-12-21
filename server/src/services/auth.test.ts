/**
 * Unit tests for session user validation and server-side role enforcement.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  getSessionUser,
  requireAdmin,
  requireAuth,
  requirePageAuth,
  type AuthUser,
} from './auth.js';

function makeResponse() {
  const res: any = {
    statusCode: 200,
    body: undefined as unknown,
    location: undefined as string | undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    type() {
      return this;
    },
    send(body: unknown) {
      this.body = body;
      return this;
    },
    redirect(code: number, location: string) {
      this.statusCode = code;
      this.location = location;
      return this;
    },
  };
  return res;
}

const adminUser: AuthUser = {
  id: 'u-admin',
  username: 'admin',
  email: 'admin@example.test',
  displayName: 'Admin',
  role: 'admin',
};
const standardUser: AuthUser = {
  id: 'u-user',
  username: 'raiden',
  email: 'raiden@example.test',
  displayName: 'Raiden',
  role: 'user',
};

describe('Session user validation', () => {
  it('accepts lowercase admin and user sessions', () => {
    assert.deepStrictEqual(getSessionUser({ session: { user: adminUser } }), adminUser);
    assert.deepStrictEqual(getSessionUser({ session: { user: standardUser } }), standardUser);
  });

  it('rejects missing and legacy role sessions', () => {
    assert.strictEqual(getSessionUser({}), null);
    assert.strictEqual(
      getSessionUser({ session: { user: { ...standardUser, role: 'KID' } } }),
      null
    );
    assert.strictEqual(
      getSessionUser({ session: { user: { ...adminUser, role: 'ADMIN' } } }),
      null
    );
  });
});

describe('Server-side role authorization', () => {
  it('returns 401 for unauthenticated API calls', () => {
    const res = makeResponse();
    let nextCalled = false;
    requireAuth({ session: {} }, res, () => (nextCalled = true));
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(nextCalled, false);
  });

  it('allows standard users on normal authenticated routes', () => {
    const res = makeResponse();
    let nextCalled = false;
    requireAuth({ session: { user: standardUser } }, res, () => (nextCalled = true));
    assert.strictEqual(nextCalled, true);
  });

  it('returns 403 when a user-role session calls an admin route', () => {
    const res = makeResponse();
    let nextCalled = false;
    requireAdmin({ session: { user: standardUser } }, res, () => (nextCalled = true));
    assert.strictEqual(res.statusCode, 403);
    assert.deepStrictEqual(res.body, { error: 'admin access required' });
    assert.strictEqual(nextCalled, false);
  });

  it('allows admin sessions on admin routes', () => {
    const res = makeResponse();
    let nextCalled = false;
    requireAdmin({ session: { user: adminUser } }, res, () => (nextCalled = true));
    assert.strictEqual(nextCalled, true);
  });

  it('redirects unauthenticated app pages to /auth/login and saves return path', () => {
    const res = makeResponse();
    const req: any = {
      method: 'GET',
      path: '/earn',
      originalUrl: '/earn?x=1',
      session: {
        returnTo: null as string | null,
        save(cb: () => void) {
          cb();
        },
      },
    };
    let nextCalled = false;
    requirePageAuth(req, res, () => (nextCalled = true));
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.location, '/auth/login');
    assert.strictEqual(req.session.returnTo, '/earn?x=1');
    assert.strictEqual(nextCalled, false);
  });

  it('returns 403 for a user-role session opening an admin page', () => {
    const res = makeResponse();
    const req: any = { method: 'GET', path: '/admin/users', session: { user: standardUser } };
    let nextCalled = false;
    requirePageAuth(req, res, () => (nextCalled = true));
    assert.strictEqual(res.statusCode, 403);
    assert.match(String(res.body), /403 Forbidden/);
    assert.strictEqual(nextCalled, false);
  });

  it('allows an admin session to open an admin page', () => {
    const res = makeResponse();
    const req: any = { method: 'GET', path: '/admin/users', session: { user: adminUser } };
    let nextCalled = false;
    requirePageAuth(req, res, () => (nextCalled = true));
    assert.strictEqual(nextCalled, true);
  });
});
