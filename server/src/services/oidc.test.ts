/**
 * Unit tests for Pocket ID OIDC helpers (PKCE, discovery, JWT verification,
 * role mapping) using a local mock identity provider.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  buildAuthorizationUrl,
  clearOidcCache,
  createPkcePair,
  exchangeAuthorizationCode,
  fetchUserInfo,
  getDiscovery,
  getOidcConfig,
  parseGroups,
  resolveRole,
  safeReturnTo,
  validateOidcConfig,
  verifyIdToken,
  OidcError,
  type OidcConfig,
} from './oidc.js';

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

describe('OIDC configuration defaults', () => {
  it('uses the documented defaults when env vars are absent', () => {
    const config = getOidcConfig({} as NodeJS.ProcessEnv);
    assert.strictEqual(config.issuerUrl, 'https://id.toptee.win');
    assert.deepStrictEqual(config.scopes, ['openid', 'profile', 'email', 'groups']);
    assert.strictEqual(config.adminGroup, 'admin');
    assert.strictEqual(config.userGroup, 'user');
  });

  it('reads all values from environment variables', () => {
    const config = getOidcConfig({
      OIDC_ISSUER_URL: 'https://id.example.test/',
      OIDC_CLIENT_ID: 'client',
      OIDC_CLIENT_SECRET: 'secret',
      OIDC_REDIRECT_URI: 'https://app.example.test/auth/callback',
      OIDC_SCOPES: 'openid email groups',
      OIDC_ADMIN_GROUP: 'owners',
      OIDC_USER_GROUP: 'members',
    } as NodeJS.ProcessEnv);
    assert.strictEqual(config.issuerUrl, 'https://id.example.test');
    assert.deepStrictEqual(config.scopes, ['openid', 'email', 'groups']);
    assert.strictEqual(config.adminGroup, 'owners');
    assert.strictEqual(config.userGroup, 'members');
  });

  it('reports missing required configuration without hardcoded credentials', () => {
    const errors = validateOidcConfig(getOidcConfig({} as NodeJS.ProcessEnv));
    assert.ok(errors.some((e) => e.includes('OIDC_CLIENT_ID')));
    assert.ok(errors.some((e) => e.includes('OIDC_CLIENT_SECRET')));
    assert.ok(errors.some((e) => e.includes('OIDC_REDIRECT_URI')));
  });
});

describe('PKCE and authorization URL', () => {
  it('matches the RFC 7636 S256 test vector', () => {
    const pair = createPkcePair('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    assert.strictEqual(pair.codeChallenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    assert.strictEqual(pair.codeChallengeMethod, 'S256');
  });

  it('builds an authorization URL with state, nonce and S256 challenge', () => {
    const config: OidcConfig = {
      issuerUrl: 'https://id.example.test',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'https://app.example.test/auth/callback',
      scopes: ['openid', 'profile', 'email', 'groups'],
      adminGroup: 'admin',
      userGroup: 'user',
    };
    const url = new URL(
      buildAuthorizationUrl(
        config,
        {
          issuer: 'https://id.example.test',
          authorization_endpoint: 'https://id.example.test/authorize',
          token_endpoint: 'https://id.example.test/token',
          jwks_uri: 'https://id.example.test/jwks.json',
        },
        { state: 'state-1', nonce: 'nonce-1', codeChallenge: 'challenge-1' }
      )
    );
    assert.strictEqual(url.origin + url.pathname, 'https://id.example.test/authorize');
    assert.strictEqual(url.searchParams.get('response_type'), 'code');
    assert.strictEqual(url.searchParams.get('client_id'), 'client-1');
    assert.strictEqual(url.searchParams.get('redirect_uri'), 'https://app.example.test/auth/callback');
    assert.strictEqual(url.searchParams.get('scope'), 'openid profile email groups');
    assert.strictEqual(url.searchParams.get('state'), 'state-1');
    assert.strictEqual(url.searchParams.get('nonce'), 'nonce-1');
    assert.strictEqual(url.searchParams.get('code_challenge'), 'challenge-1');
    assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256');
  });
});

describe('Groups and role mapping', () => {
  const config = { adminGroup: 'admin', userGroup: 'user' };

  it('parses array, comma and whitespace separated groups', () => {
    assert.deepStrictEqual(parseGroups(['admin', ' user ']), ['admin', 'user']);
    assert.deepStrictEqual(parseGroups('admin, user'), ['admin', 'user']);
    assert.deepStrictEqual(parseGroups('admin user'), ['admin', 'user']);
    assert.deepStrictEqual(parseGroups('["admin"]'), ['admin']);
    assert.deepStrictEqual(parseGroups(undefined), []);
  });

  it('maps admin group to admin and user group to user', () => {
    assert.strictEqual(resolveRole(['admin'], config), 'admin');
    assert.strictEqual(resolveRole(['user'], config), 'user');
  });

  it('prefers admin when both groups are present', () => {
    assert.strictEqual(resolveRole(['user', 'admin'], config), 'admin');
  });

  it('denies accounts in neither group', () => {
    assert.strictEqual(resolveRole(['other'], config), null);
    assert.strictEqual(resolveRole([], config), null);
    assert.strictEqual(resolveRole(undefined, config), null);
  });
});

describe('Return-to validation', () => {
  it('accepts safe local paths', () => {
    assert.strictEqual(safeReturnTo('/admin/users?x=1', '/'), '/admin/users?x=1');
    assert.strictEqual(safeReturnTo('/store', '/'), '/store');
  });

  it('rejects open redirects and auth paths', () => {
    assert.strictEqual(safeReturnTo('//evil.example', '/'), '/');
    assert.strictEqual(safeReturnTo('https://evil.example', '/'), '/');
    assert.strictEqual(safeReturnTo('/\\evil.example', '/'), '/');
    assert.strictEqual(safeReturnTo('/auth/login', '/'), '/');
    assert.strictEqual(safeReturnTo('', '/admin'), '/admin');
  });
});

describe('OIDC discovery, token exchange and ID token verification', () => {
  let server: http.Server;
  let baseUrl = '';
  let privateKey: crypto.KeyObject;
  let publicJwk: crypto.JsonWebKey & { kid: string; alg: string; use: string };
  let config: OidcConfig;

  const now = () => Math.floor(Date.now() / 1000);

  function signIdToken(payload: Record<string, unknown>, kid = 'test-key'): string {
    const header = { alg: 'RS256', kid, typ: 'JWT' };
    const signingInput = `${base64urlJson(header)}.${base64urlJson(payload)}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url');
    return `${signingInput}.${signature}`;
  }

  function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const ts = now();
    return {
      iss: baseUrl,
      aud: 'client-123',
      sub: 'pocket-sub-1',
      email: 'alice@example.test',
      name: 'Alice',
      nonce: 'nonce-123',
      iat: ts,
      exp: ts + 300,
      groups: ['user'],
      ...overrides,
    };
  }

  before(async () => {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    const exported = pair.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
    publicJwk = { ...exported, kid: 'test-key', alg: 'RS256', use: 'sig' };

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1');
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/.well-known/openid-configuration') {
        return json(200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          userinfo_endpoint: `${baseUrl}/userinfo`,
          jwks_uri: `${baseUrl}/jwks.json`,
          id_token_signing_alg_values_supported: ['RS256'],
        });
      }
      if (url.pathname === '/jwks.json') {
        return json(200, { keys: [publicJwk] });
      }
      if (url.pathname === '/userinfo') {
        if (req.headers.authorization !== 'Bearer access-token-1') {
          return json(401, { error: 'invalid_token' });
        }
        return json(200, { sub: 'pocket-sub-1', groups: ['admin'] });
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let raw = '';
        req.on('data', (chunk) => (raw += chunk));
        req.on('end', () => {
          const body = new URLSearchParams(raw);
          if (
            body.get('grant_type') !== 'authorization_code' ||
            body.get('code') !== 'code-1' ||
            body.get('code_verifier') !== 'verifier-1' ||
            body.get('client_id') !== 'client-123' ||
            body.get('client_secret') !== 'secret-123' ||
            body.get('redirect_uri') !== 'http://localhost:3000/auth/callback'
          ) {
            return json(400, { error: 'invalid_grant' });
          }
          return json(200, {
            access_token: 'access-token-1',
            token_type: 'Bearer',
            expires_in: 300,
            id_token: signIdToken(validClaims()),
          });
        });
        return;
      }
      json(404, { error: 'not_found' });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('mock server did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
    config = {
      issuerUrl: baseUrl,
      clientId: 'client-123',
      clientSecret: 'secret-123',
      redirectUri: 'http://localhost:3000/auth/callback',
      scopes: ['openid', 'profile', 'email', 'groups'],
      adminGroup: 'admin',
      userGroup: 'user',
    };
    clearOidcCache();
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    clearOidcCache();
  });

  it('discovers endpoints from the configured issuer', async () => {
    const discovery = await getDiscovery(config);
    assert.strictEqual(discovery.issuer, baseUrl);
    assert.strictEqual(discovery.token_endpoint, `${baseUrl}/token`);
    assert.strictEqual(discovery.jwks_uri, `${baseUrl}/jwks.json`);
  });

  it('exchanges an authorization code with PKCE verifier and client secret', async () => {
    const discovery = await getDiscovery(config);
    const tokens = await exchangeAuthorizationCode({
      config,
      discovery,
      code: 'code-1',
      codeVerifier: 'verifier-1',
    });
    assert.strictEqual(tokens.token_type, 'Bearer');
    assert.ok(tokens.id_token);
    const claims = await verifyIdToken(tokens.id_token, {
      config,
      discovery,
      expectedNonce: 'nonce-123',
    });
    assert.strictEqual(claims.sub, 'pocket-sub-1');
    assert.strictEqual(claims.email, 'alice@example.test');
    assert.strictEqual(resolveRole(claims.groups, config), 'user');
  });

  it('rejects a wrong nonce', async () => {
    const discovery = await getDiscovery(config);
    const token = signIdToken(validClaims());
    await assert.rejects(
      () => verifyIdToken(token, { config, discovery, expectedNonce: 'wrong-nonce' }),
      (err: unknown) => err instanceof OidcError && err.code === 'id_token_nonce_invalid'
    );
  });

  it('rejects an ID token for another audience', async () => {
    const discovery = await getDiscovery(config);
    const token = signIdToken(validClaims({ aud: 'another-client' }));
    await assert.rejects(
      () => verifyIdToken(token, { config, discovery, expectedNonce: 'nonce-123' }),
      (err: unknown) => err instanceof OidcError && err.code === 'id_token_audience_invalid'
    );
  });

  it('rejects a tampered ID token signature', async () => {
    const discovery = await getDiscovery(config);
    const token = signIdToken(validClaims());
    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${Buffer.from('bad-signature').toString('base64url')}`;
    await assert.rejects(
      () => verifyIdToken(tampered, { config, discovery, expectedNonce: 'nonce-123' }),
      (err: unknown) => err instanceof OidcError && err.code === 'id_token_signature_invalid'
    );
  });

  it('rejects an expired ID token', async () => {
    const discovery = await getDiscovery(config);
    const token = signIdToken(validClaims({ exp: now() - 3600 }));
    await assert.rejects(
      () => verifyIdToken(token, { config, discovery, expectedNonce: 'nonce-123' }),
      (err: unknown) => err instanceof OidcError && err.code === 'id_token_expired'
    );
  });

  it('fetches groups from UserInfo when needed', async () => {
    const discovery = await getDiscovery(config);
    const userInfo = await fetchUserInfo(discovery, 'access-token-1');
    assert.deepStrictEqual(userInfo.groups, ['admin']);
    assert.strictEqual(resolveRole(userInfo.groups, config), 'admin');
  });

  it('rejects token exchange errors without leaking configuration', async () => {
    const discovery = await getDiscovery(config);
    await assert.rejects(
      () =>
        exchangeAuthorizationCode({
          config,
          discovery,
          code: 'wrong-code',
          codeVerifier: 'verifier-1',
        }),
      (err: unknown) =>
        err instanceof OidcError &&
        err.code === 'token_exchange_failed' &&
        !err.message.includes('secret-123')
    );
  });
});
