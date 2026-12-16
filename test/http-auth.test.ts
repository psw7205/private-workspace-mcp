import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type JWK, type CryptoKey } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createJwtAuthenticator, resolveJwksUri } from '../src/http/auth.js';
import { ALLOWED_OAUTH_ALGORITHMS, type OAuthConfig } from '../src/http/config.js';

interface MockIdp {
  baseUrl: string;
  jwksUrl: URL;
  setJwksStatus: (status: number) => void;
  setDiscoveryHandler: (handler: (req: IncomingMessage, res: ServerResponse) => void) => void;
  sign: (claims: Record<string, unknown>, opts?: { alg?: 'RS256' | 'ES256' | 'EdDSA'; kid?: string; key?: CryptoKey; expOffsetSec?: number | null }) => Promise<string>;
  close: () => Promise<void>;
}

async function startMockIdp(): Promise<MockIdp> {
  const rs = await generateKeyPair('RS256');
  const es = await generateKeyPair('ES256');
  const ed = await generateKeyPair('EdDSA');
  const keys: Record<'RS256' | 'ES256' | 'EdDSA', { kid: string; privateKey: CryptoKey; jwk: JWK }> = {
    RS256: { kid: 'rs-1', privateKey: rs.privateKey, jwk: { ...(await exportJWK(rs.publicKey)), kid: 'rs-1', alg: 'RS256', use: 'sig' } },
    ES256: { kid: 'es-1', privateKey: es.privateKey, jwk: { ...(await exportJWK(es.publicKey)), kid: 'es-1', alg: 'ES256', use: 'sig' } },
    EdDSA: { kid: 'ed-1', privateKey: ed.privateKey, jwk: { ...(await exportJWK(ed.publicKey)), kid: 'ed-1', alg: 'EdDSA', use: 'sig' } },
  };
  let jwksStatus = 200;
  let customDiscovery: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;

  const server: Server = createServer((req, res) => {
    if (req.url === '/jwks.json') {
      if (jwksStatus !== 200) {
        res.writeHead(jwksStatus, { 'Content-Type': 'text/plain' });
        res.end('upstream error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: Object.values(keys).map((k) => k.jwk) }));
      return;
    }
    if (customDiscovery) {
      customDiscovery(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    jwksUrl: new URL(`${baseUrl}/jwks.json`),
    setJwksStatus: (status) => {
      jwksStatus = status;
    },
    setDiscoveryHandler: (handler) => {
      customDiscovery = handler;
    },
    sign: async (claims, opts = {}) => {
      const alg = opts.alg ?? 'RS256';
      const entry = keys[alg];
      const jwt = new SignJWT(claims).setProtectedHeader({ alg, kid: opts.kid ?? entry.kid });
      if (opts.expOffsetSec !== null) {
        jwt.setExpirationTime(Math.floor(Date.now() / 1000) + (opts.expOffsetSec ?? 300));
      }
      return jwt.sign(opts.key ?? entry.privateKey);
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('resolveJwksUri', () => {
  let idp: MockIdp;

  beforeAll(async () => {
    idp = await startMockIdp();
  });

  afterAll(async () => {
    await idp.close();
  });

  it('returns explicit jwksUri without making network requests', async () => {
    let fetched = false;
    const url = await resolveJwksUri(
      { issuer: 'https://unreachable.invalid/', jwksUri: 'https://unreachable.invalid/keys.json' },
      {
        fetch: async () => {
          fetched = true;
          throw new Error('should not fetch');
        },
      },
    );
    expect(fetched).toBe(false);
    expect(url.href).toBe('https://unreachable.invalid/keys.json');
  });

  it('discovers jwks_uri via OIDC well-known when issuer has a trailing slash without double slashes', async () => {
    const requestedPaths: string[] = [];
    const issuer = `${idp.baseUrl}/`;
    idp.setDiscoveryHandler((req, res) => {
      requestedPaths.push(req.url ?? '');
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ issuer, jwks_uri: idp.jwksUrl.href }));
        return;
      }
      res.writeHead(404).end();
    });

    const url = await resolveJwksUri({ issuer });
    expect(requestedPaths).toEqual(['/.well-known/openid-configuration']);
    expect(url.href).toBe(idp.jwksUrl.href);
  });

  it('falls back to RFC 8414 path-inserted well-known for path-bearing issuers', async () => {
    const requestedPaths: string[] = [];
    const issuer = `${idp.baseUrl}/realms/main`;
    idp.setDiscoveryHandler((req, res) => {
      requestedPaths.push(req.url ?? '');
      if (req.url === '/.well-known/oauth-authorization-server/realms/main') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ issuer, jwks_uri: idp.jwksUrl.href }));
        return;
      }
      res.writeHead(404).end();
    });

    const url = await resolveJwksUri({ issuer });
    expect(requestedPaths).toEqual([
      '/realms/main/.well-known/openid-configuration',
      '/.well-known/oauth-authorization-server/realms/main',
    ]);
    expect(url.href).toBe(idp.jwksUrl.href);
  });

  it('rejects discovery metadata whose issuer does not match MCP_OAUTH_ISSUER (mix-up defense)', async () => {
    const issuer = `${idp.baseUrl}/realms/main`;
    idp.setDiscoveryHandler((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ issuer: `${idp.baseUrl}/realms/other`, jwks_uri: idp.jwksUrl.href }));
    });
    await expect(resolveJwksUri({ issuer })).rejects.toThrow(/issuer/i);
  });

  it('rejects non-HTTPS external jwks_uri from discovery metadata', async () => {
    const issuer = `${idp.baseUrl}/`;
    idp.setDiscoveryHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ issuer, jwks_uri: 'http://evil.example.com/jwks.json' }));
    });
    await expect(resolveJwksUri({ issuer })).rejects.toThrow(/https/i);
  });
});

describe('createJwtAuthenticator', () => {
  let idp: MockIdp;
  const publicUrl = new URL('https://mcp.example.com/mcp');

  beforeAll(async () => {
    idp = await startMockIdp();
  });

  afterAll(async () => {
    await idp.close();
  });

  function makeAuth(overrides: Partial<OAuthConfig> = {}, jwksUrl = idp.jwksUrl) {
    const oauth: OAuthConfig = {
      issuer: `${idp.baseUrl}/`,
      audience: publicUrl.href,
      allowedSubjects: ['auth0|owner-1'],
      requiredScopes: [],
      algorithms: [...ALLOWED_OAUTH_ALGORITHMS],
      tokenSource: 'authorization',
      ...overrides,
    };
    return createJwtAuthenticator({ oauth, publicUrl, jwksUrl, cooldownDurationMs: 0, timeoutDurationMs: 1000 });
  }

  function makeReq(authHeader?: string): Request {
    const headers = new Headers();
    if (authHeader !== undefined) headers.set('authorization', authHeader);
    return new Request(publicUrl, { method: 'POST', headers });
  }

  it.each(['RS256', 'ES256', 'EdDSA'] as const)('accepts valid %s JWT and extracts subject, clientId, and scopes', async (alg) => {
    const auth = makeAuth();
    const token = await idp.sign(
      { iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1', azp: 'gemini-app', scope: 'mcp:read mcp:write', scp: ['extra'] },
      { alg },
    );
    const result = await auth.authenticate(makeReq(`Bearer ${token}`));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.subject).toBe('auth0|owner-1');
      expect(result.authInfo.clientId).toBe('gemini-app');
      expect(result.authInfo.scopes).toEqual(['mcp:read', 'mcp:write', 'extra']);
      expect(result.authInfo.extra).toEqual({ subject: 'auth0|owner-1' });
      expect(typeof result.authInfo.expiresAt).toBe('number');
    }
  });

  it('accepts case-insensitive bearer scheme and falls back clientId from client_id to sub', async () => {
    const auth = makeAuth();
    const withClientId = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1', client_id: 'cid-1' });
    const r1 = await auth.authenticate(makeReq(`bearer ${withClientId}`));
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.authInfo.clientId).toBe('cid-1');

    const subOnly = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' });
    const r2 = await auth.authenticate(makeReq(`Bearer ${subOnly}`));
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.authInfo.clientId).toBe('auth0|owner-1');
  });

  it.each([
    ['missing header', undefined],
    ['Basic scheme', 'Basic dXNlcjpwYXNz'],
    ['empty bearer token', 'Bearer   '],
    ['comma-combined headers', 'Bearer abc, Bearer def'],
    ['token with internal space', 'Bearer abc def'],
  ])('rejects malformed or absent Authorization header (%s) with 401 missing_token', async (_label, header) => {
    const auth = makeAuth();
    const result = await auth.authenticate(makeReq(header));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.reason).toBe('missing_token');
      expect(result.response.status).toBe(401);
      expect(result.response.headers.get('www-authenticate')).toContain(
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
      );
    }
  });

  describe('token source', () => {
    const audTag = 'access-app-aud-tag';
    const accessClaims = () => ({ iss: `${idp.baseUrl}/`, aud: [audTag], sub: 'access-user-1', type: 'app' });
    const accessAuth = () => makeAuth({ tokenSource: 'cloudflare-access', audience: audTag, allowedSubjects: ['access-user-1'] });
    const request = (headers: Record<string, string>) => new Request(publicUrl, { method: 'POST', headers });

    it('verifies Cf-Access-Jwt-Assertion and ignores the opaque Authorization token in cloudflare-access mode', async () => {
      const token = await idp.sign(accessClaims());
      const result = await accessAuth().authenticate(request({ 'cf-access-jwt-assertion': token, authorization: 'Bearer oauth:opaque' }));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.subject).toBe('access-user-1');
        expect(result.authInfo.clientId).toBe('access-user-1');
      }
    });

    it('does not fall back to the other header in either mode', async () => {
      const token = await idp.sign(accessClaims());
      const viaBearer = await accessAuth().authenticate(request({ authorization: `Bearer ${token}` }));
      expect(viaBearer).toMatchObject({ ok: false, status: 401, reason: 'missing_token' });

      const bearerMode = makeAuth({ audience: audTag, allowedSubjects: ['access-user-1'] });
      const viaAccess = await bearerMode.authenticate(request({ 'cf-access-jwt-assertion': token }));
      expect(viaAccess).toMatchObject({ ok: false, status: 401, reason: 'missing_token' });
    });

    it('still enforces signature, audience, and subject on the Access assertion', async () => {
      const send = async (token: string) => accessAuth().authenticate(request({ 'cf-access-jwt-assertion': token }));
      const { privateKey } = await generateKeyPair('RS256');
      expect(await send(await idp.sign(accessClaims(), { key: privateKey }))).toMatchObject({ status: 401, reason: 'invalid_token' });
      expect(await send(await idp.sign({ ...accessClaims(), aud: ['other-app'] }))).toMatchObject({ status: 401, reason: 'invalid_token' });
      // Access service tokens carry an empty sub.
      expect(await send(await idp.sign({ ...accessClaims(), sub: '' }))).toMatchObject({ status: 401, reason: 'invalid_token' });
      expect(await send(await idp.sign({ ...accessClaims(), sub: 'access-user-2' }))).toMatchObject({ status: 403, reason: 'subject_not_allowed' });
    });
  });

  it('rejects alg=none, HS256 symmetric token, bad signature, missing exp/sub, wrong iss/aud, and unknown kid with 401 invalid_token', async () => {
    const auth = makeAuth();
    const b64u = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const noneToken = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1', exp: Math.floor(Date.now() / 1000) + 300 })}.`;
    const hs256Token = await new SignJWT({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('super-secret-symmetric-key-for-test'));
    const otherKey = await generateKeyPair('RS256');
    const badSig = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' }, { key: otherKey.privateKey });
    const noExp = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' }, { expOffsetSec: null });
    const noSub = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href });
    const wrongIss = await idp.sign({ iss: 'https://other-idp.example.com/', aud: publicUrl.href, sub: 'auth0|owner-1' });
    const wrongAud = await idp.sign({ iss: `${idp.baseUrl}/`, aud: 'https://other.example.com/mcp', sub: 'auth0|owner-1' });
    const unknownKid = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' }, { kid: 'missing-kid' });

    for (const token of [noneToken, hs256Token, badSig, noExp, noSub, wrongIss, wrongAud, unknownKid, 'not-a-jwt']) {
      const result = await auth.authenticate(makeReq(`Bearer ${token}`));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(401);
        expect(result.reason).toBe('invalid_token');
        const body = await result.response.text();
        expect(body).not.toContain(token);
        expect(result.response.headers.get('www-authenticate')).toContain('resource_metadata=');
      }
    }
  });

  it('honors 30s clockTolerance on exp and rejects tokens expired past 30s', async () => {
    const auth = makeAuth();
    const withinSkew = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' }, { expOffsetSec: -15 });
    expect((await auth.authenticate(makeReq(`Bearer ${withinSkew}`))).ok).toBe(true);

    const pastSkew = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' }, { expOffsetSec: -45 });
    const expired = await auth.authenticate(makeReq(`Bearer ${pastSkew}`));
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.status).toBe(401);
      expect(expired.reason).toBe('invalid_token');
    }
  });

  it('evaluates sub allowlist BEFORE required scopes so unauthorized users never learn required scopes', async () => {
    const auth = makeAuth({ requiredScopes: ['mcp:secret-scope'] });
    // Subject is NOT allowed AND token lacks required scope.
    const token = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|intruder', azp: 'some-client' });
    const result = await auth.authenticate(makeReq(`Bearer ${token}`));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.reason).toBe('subject_not_allowed');
      expect(result.subject).toBe('auth0|intruder');
      expect(result.clientId).toBe('some-client');
      expect(result.response.headers.get('www-authenticate')).toBeNull();
      const body = await result.response.json();
      expect(body).toEqual({ error: 'access_denied', error_description: 'subject is not allowed' });
      expect(JSON.stringify(body)).not.toContain('mcp:secret-scope');
    }
  });

  it('returns 403 insufficient_scope with WWW-Authenticate when an allowed subject lacks required scopes', async () => {
    const auth = makeAuth({ requiredScopes: ['mcp:read', 'mcp:write'] });
    const token = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1', scope: 'mcp:read' });
    const result = await auth.authenticate(makeReq(`Bearer ${token}`));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.reason).toBe('insufficient_scope');
      expect(result.subject).toBe('auth0|owner-1');
      const wwwAuth = result.response.headers.get('www-authenticate') ?? '';
      expect(wwwAuth).toContain('insufficient_scope');
      expect(wwwAuth).toContain('resource_metadata=');
    }
  });

  it('returns 503 with Retry-After when upstream JWKS endpoint fails at runtime (preserving client OAuth session)', async () => {
    const token = await idp.sign({ iss: `${idp.baseUrl}/`, aud: publicUrl.href, sub: 'auth0|owner-1' });
    const auth = makeAuth();
    idp.setJwksStatus(500);
    try {
      const result = await auth.authenticate(makeReq(`Bearer ${token}`));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(503);
        expect(result.reason).toBe('jwks_unavailable');
        expect(result.response.status).toBe(503);
        expect(result.response.headers.get('retry-after')).toBe('5');
        const body = await result.response.json();
        expect(body).toEqual({
          error: 'temporarily_unavailable',
          error_description: 'authentication service temporarily unavailable',
        });
      }
    } finally {
      idp.setJwksStatus(200);
    }
  });
});
