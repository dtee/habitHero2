/**
 * Pocket ID / OpenID Connect helpers.
 *
 * Implements Authorization Code Flow + PKCE (S256) using the provider's
 * discovery document, JWKS signature verification, ID-token claim checks and
 * optional UserInfo lookup. No client secrets are hardcoded here: all values
 * come from environment variables (see getOidcConfig).
 */
import crypto from 'crypto';

export interface OidcConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
  adminGroup: string;
  userGroup: string;
}

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
  id_token_signing_alg_values_supported?: string[];
}

export interface OidcTokens {
  access_token?: string;
  id_token: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  refresh_token?: string;
}

export interface OidcClaims {
  sub: string;
  email?: string;
  name?: string;
  preferred_username?: string;
  groups?: unknown;
  [key: string]: unknown;
}

export type Role = 'admin' | 'user';

interface Jwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  [key: string]: unknown;
}

export class OidcError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly httpStatus = 502
  ) {
    super(message);
    this.name = 'OidcError';
  }
}

const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const JWKS_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

const discoveryCache = new Map<string, { value: OidcDiscovery; expiresAt: number }>();
const jwksCache = new Map<string, { keys: Jwk[]; expiresAt: number }>();

export function clearOidcCache(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

export function getOidcConfig(env: NodeJS.ProcessEnv = process.env): OidcConfig {
  const issuerUrl = (env.OIDC_ISSUER_URL?.trim() || 'https://id.toptee.win').replace(/\/+$/, '');
  const scopeText = env.OIDC_SCOPES?.trim() || 'openid profile email groups';
  return {
    issuerUrl,
    clientId: env.OIDC_CLIENT_ID?.trim() ?? '',
    clientSecret: env.OIDC_CLIENT_SECRET?.trim() ?? '',
    redirectUri: env.OIDC_REDIRECT_URI?.trim() ?? '',
    scopes: scopeText.split(/\s+/).filter(Boolean),
    adminGroup: env.OIDC_ADMIN_GROUP?.trim() || 'admin',
    userGroup: env.OIDC_USER_GROUP?.trim() || 'user',
  };
}

export function validateOidcConfig(config: OidcConfig): string[] {
  const errors: string[] = [];
  if (!config.clientId) errors.push('OIDC_CLIENT_ID is not set.');
  if (!config.clientSecret) errors.push('OIDC_CLIENT_SECRET is not set.');
  if (!config.redirectUri) errors.push('OIDC_REDIRECT_URI is not set.');
  else {
    try {
      const parsed = new URL(config.redirectUri);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push('OIDC_REDIRECT_URI must be an http(s) URL.');
      }
    } catch {
      errors.push('OIDC_REDIRECT_URI is not a valid URL.');
    }
  }
  if (!config.scopes.includes('openid')) errors.push('OIDC_SCOPES must include "openid".');
  return errors;
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function createPkcePair(verifier: string = randomToken(32)): {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
} {
  const codeChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { codeVerifier: verifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function buildAuthorizationUrl(
  config: OidcConfig,
  discovery: OidcDiscovery,
  params: { state: string; nonce: string; codeChallenge: string }
): string {
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', config.scopes.join(' '));
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function parseGroups(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parseGroups(parsed);
      } catch {
        /* fall through to whitespace/comma splitting */
      }
    }
    return trimmed
      .split(/[,\s]+/)
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return [];
}

export function resolveRole(groups: unknown, config: Pick<OidcConfig, 'adminGroup' | 'userGroup'>): Role | null {
  const values = new Set(parseGroups(groups));
  if (values.has(config.adminGroup)) return 'admin';
  if (values.has(config.userGroup)) return 'user';
  return null;
}

export function safeReturnTo(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return fallback;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;
  try {
    const base = 'http://habit-hero.local';
    const parsed = new URL(trimmed, base);
    if (parsed.origin !== base) return fallback;
    if (parsed.pathname.startsWith('/auth/')) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

function ensureHttpUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new OidcError(`Identity provider discovery is missing ${label}.`, 'discovery_invalid', 502);
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
  } catch {
    throw new OidcError(`Identity provider discovery has an invalid ${label}.`, 'discovery_invalid', 502);
  }
  return value;
}

async function fetchJson(url: string, init?: RequestInit): Promise<any> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new OidcError(
      `Could not reach Pocket ID (${(err as Error).message}). Please try again.`,
      'provider_unreachable',
      502
    );
  }
  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (response.ok) {
        throw new OidcError('Pocket ID returned an invalid JSON response.', 'provider_invalid_response', 502);
      }
    }
  }
  if (!response.ok) {
    const providerError =
      data && typeof data === 'object' && typeof data.error === 'string' ? data.error : `http_${response.status}`;
    throw new OidcError(`Pocket ID request failed (${providerError}).`, 'provider_error', 502);
  }
  return data;
}

export async function getDiscovery(config: OidcConfig): Promise<OidcDiscovery> {
  const cached = discoveryCache.get(config.issuerUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const discoveryUrl = `${config.issuerUrl}/.well-known/openid-configuration`;
  const data = await fetchJson(discoveryUrl, { headers: { Accept: 'application/json' } });
  if (!data || typeof data !== 'object') {
    throw new OidcError('Pocket ID discovery response is empty.', 'discovery_invalid', 502);
  }
  const discovery: OidcDiscovery = {
    issuer: ensureHttpUrl(data.issuer, 'issuer').replace(/\/+$/, ''),
    authorization_endpoint: ensureHttpUrl(data.authorization_endpoint, 'authorization_endpoint'),
    token_endpoint: ensureHttpUrl(data.token_endpoint, 'token_endpoint'),
    userinfo_endpoint:
      typeof data.userinfo_endpoint === 'string' && data.userinfo_endpoint
        ? ensureHttpUrl(data.userinfo_endpoint, 'userinfo_endpoint')
        : undefined,
    jwks_uri: ensureHttpUrl(data.jwks_uri, 'jwks_uri'),
    id_token_signing_alg_values_supported: Array.isArray(data.id_token_signing_alg_values_supported)
      ? data.id_token_signing_alg_values_supported.filter((v: unknown): v is string => typeof v === 'string')
      : undefined,
  };
  if (discovery.issuer !== config.issuerUrl) {
    throw new OidcError(
      'Pocket ID discovery issuer does not match OIDC_ISSUER_URL.',
      'discovery_issuer_mismatch',
      502
    );
  }
  discoveryCache.set(config.issuerUrl, { value: discovery, expiresAt: Date.now() + DISCOVERY_TTL_MS });
  return discovery;
}

async function getJwks(jwksUri: string, forceRefresh = false): Promise<Jwk[]> {
  const cached = jwksCache.get(jwksUri);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.keys;

  const data = await fetchJson(jwksUri, { headers: { Accept: 'application/json' } });
  if (!data || !Array.isArray(data.keys)) {
    throw new OidcError('Pocket ID JWKS response is invalid.', 'jwks_invalid', 502);
  }
  const keys = data.keys.filter(
    (key: unknown): key is Jwk =>
      !!key && typeof key === 'object' && typeof (key as { kty?: unknown }).kty === 'string'
  );
  jwksCache.set(jwksUri, { keys, expiresAt: Date.now() + JWKS_TTL_MS });
  return keys;
}

export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

export function decodeJwt(token: string): DecodedJwt {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new OidcError('Pocket ID returned a malformed ID token.', 'id_token_invalid', 502);
  }
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
      throw new Error('JWT segments are not objects');
    }
    return {
      header,
      payload,
      signingInput: `${parts[0]}.${parts[1]}`,
      signature: Buffer.from(parts[2], 'base64url'),
    };
  } catch (err) {
    if (err instanceof OidcError) throw err;
    throw new OidcError('Pocket ID returned a malformed ID token.', 'id_token_invalid', 502);
  }
}

function selectSigningKey(keys: Jwk[], header: Record<string, unknown>): Jwk | undefined {
  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  const alg = typeof header.alg === 'string' ? header.alg : undefined;
  const candidates = keys.filter((key) => {
    if (key.use && key.use !== 'sig') return false;
    if (alg && key.alg && key.alg !== alg) return false;
    if (kid && key.kid && key.kid !== kid) return false;
    return key.kty === 'RSA' || key.kty === 'EC';
  });
  if (kid) {
    return candidates.find((key) => key.kid === kid) ?? candidates[0];
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

function verifySignature(decoded: DecodedJwt, jwk: Jwk, alg: string): boolean {
  const rsaAlgorithms: Record<string, string> = {
    RS256: 'RSA-SHA256',
    RS384: 'RSA-SHA384',
    RS512: 'RSA-SHA512',
  };
  const ecAlgorithms: Record<string, string> = {
    ES256: 'SHA256',
    ES384: 'SHA384',
    ES512: 'SHA512',
  };
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey({ key: jwk as unknown as crypto.JsonWebKey, format: 'jwk' });
  } catch {
    return false;
  }
  const data = Buffer.from(decoded.signingInput, 'utf8');
  if (rsaAlgorithms[alg]) {
    return crypto.verify(rsaAlgorithms[alg], data, key, decoded.signature);
  }
  if (ecAlgorithms[alg]) {
    return crypto.verify(
      ecAlgorithms[alg],
      data,
      { key, dsaEncoding: 'ieee-p1363' } as any,
      decoded.signature
    );
  }
  return false;
}

export interface VerifyIdTokenOptions {
  config: OidcConfig;
  discovery: OidcDiscovery;
  expectedNonce: string;
  nowSeconds?: number;
  clockSkewSeconds?: number;
}

export async function verifyIdToken(idToken: string, options: VerifyIdTokenOptions): Promise<OidcClaims> {
  const { config, discovery, expectedNonce } = options;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 60;

  const decoded = decodeJwt(idToken);
  const alg = typeof decoded.header.alg === 'string' ? decoded.header.alg : '';
  const allowedAlgs = discovery.id_token_signing_alg_values_supported?.length
    ? discovery.id_token_signing_alg_values_supported
    : ['RS256'];
  if (!alg || alg.toLowerCase() === 'none' || !allowedAlgs.includes(alg)) {
    throw new OidcError('Pocket ID returned an ID token with an unsupported signing algorithm.', 'id_token_alg_invalid', 502);
  }

  let keys = await getJwks(discovery.jwks_uri);
  let jwk = selectSigningKey(keys, decoded.header);
  if (!jwk) {
    keys = await getJwks(discovery.jwks_uri, true);
    jwk = selectSigningKey(keys, decoded.header);
  }
  if (!jwk || !verifySignature(decoded, jwk, alg)) {
    throw new OidcError('Pocket ID ID token signature could not be verified.', 'id_token_signature_invalid', 502);
  }

  const claims = decoded.payload as OidcClaims;
  if (claims.iss !== discovery.issuer) {
    throw new OidcError('Pocket ID ID token issuer does not match.', 'id_token_issuer_invalid', 502);
  }

  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(config.clientId)) {
    throw new OidcError('Pocket ID ID token was issued for another client.', 'id_token_audience_invalid', 502);
  }
  if (audience.length > 1 && claims.azp !== config.clientId) {
    throw new OidcError('Pocket ID ID token authorized party does not match.', 'id_token_azp_invalid', 502);
  }
  if (typeof claims.azp === 'string' && claims.azp !== config.clientId) {
    throw new OidcError('Pocket ID ID token authorized party does not match.', 'id_token_azp_invalid', 502);
  }

  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp < now - skew) {
    throw new OidcError('Pocket ID ID token has expired.', 'id_token_expired', 502);
  }
  if (typeof claims.iat === 'number' && claims.iat > now + skew) {
    throw new OidcError('Pocket ID ID token was issued in the future.', 'id_token_iat_invalid', 502);
  }
  if (typeof claims.nbf === 'number' && claims.nbf > now + skew) {
    throw new OidcError('Pocket ID ID token is not valid yet.', 'id_token_nbf_invalid', 502);
  }
  if (!expectedNonce || claims.nonce !== expectedNonce) {
    throw new OidcError('Pocket ID ID token nonce did not match.', 'id_token_nonce_invalid', 502);
  }
  if (typeof claims.sub !== 'string' || !claims.sub.trim()) {
    throw new OidcError('Pocket ID ID token is missing the subject (sub) claim.', 'id_token_subject_missing', 502);
  }
  return claims;
}

export interface ExchangeCodeOptions {
  config: OidcConfig;
  discovery: OidcDiscovery;
  code: string;
  codeVerifier: string;
}

export async function exchangeAuthorizationCode(options: ExchangeCodeOptions): Promise<OidcTokens> {
  const { config, discovery, code, codeVerifier } = options;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code_verifier: codeVerifier,
  });
  let response: Response;
  try {
    response = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new OidcError(
      `Could not reach Pocket ID to finish sign-in (${(err as Error).message}). Please try again.`,
      'token_endpoint_unreachable',
      502
    );
  }
  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      /* handled below */
    }
  }
  if (!response.ok) {
    const providerError =
      data && typeof data === 'object' && typeof data.error === 'string' ? data.error : `http_${response.status}`;
    throw new OidcError(
      `Pocket ID rejected the sign-in attempt (${providerError}). Please try again.`,
      'token_exchange_failed',
      502
    );
  }
  if (!data || typeof data !== 'object' || typeof data.id_token !== 'string') {
    throw new OidcError('Pocket ID did not return an ID token.', 'token_response_invalid', 502);
  }
  if (typeof data.token_type === 'string' && data.token_type.toLowerCase() !== 'bearer') {
    throw new OidcError('Pocket ID returned an unsupported token type.', 'token_response_invalid', 502);
  }
  return data as OidcTokens;
}

export async function fetchUserInfo(
  discovery: OidcDiscovery,
  accessToken: string
): Promise<Record<string, unknown>> {
  if (!discovery.userinfo_endpoint) {
    throw new OidcError('Pocket ID discovery does not advertise a UserInfo endpoint.', 'userinfo_unavailable', 502);
  }
  const data = await fetchJson(discovery.userinfo_endpoint, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new OidcError('Pocket ID UserInfo response is invalid.', 'userinfo_invalid', 502);
  }
  return data as Record<string, unknown>;
}
