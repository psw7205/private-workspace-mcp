import { describe, expect, it } from 'vitest';

import { describeHttpConfig, parseCli } from '../src/cli.js';
import { ALLOWED_OAUTH_ALGORITHMS, isLoopbackHost, loadHttpConfig } from '../src/http/config.js';

const minimalEnv = {
  MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/mcp',
  MCP_OAUTH_ISSUER: 'https://tenant.example.com/',
  MCP_OAUTH_ALLOWED_SUBJECTS: 'auth0|owner-1',
};

describe('loadHttpConfig', () => {
  it('applies documented defaults from minimal required env', () => {
    const config = loadHttpConfig(minimalEnv);
    expect(config.publicUrl.href).toBe('https://mcp.example.com/mcp');
    expect(config.mcpPath).toBe('/mcp');
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3000);
    expect(config.allowedOrigins).toEqual(['mcp.example.com']);
    expect(config.rateLimitPerMin).toBe(120);
    expect(config.oauth).toEqual({
      issuer: 'https://tenant.example.com/',
      audience: 'https://mcp.example.com/mcp',
      allowedSubjects: ['auth0|owner-1'],
      requiredScopes: [],
      algorithms: [...ALLOWED_OAUTH_ALGORITHMS],
      tokenSource: 'authorization',
    });
  });

  it('normalizes trailing slash on non-root MCP_HTTP_PUBLIC_URL and preserves root path', () => {
    const withTrailing = loadHttpConfig({ ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/api/mcp/' });
    expect(withTrailing.publicUrl.href).toBe('https://mcp.example.com/api/mcp');
    expect(withTrailing.mcpPath).toBe('/api/mcp');
    expect(withTrailing.oauth.audience).toBe('https://mcp.example.com/api/mcp');

    const root = loadHttpConfig({ ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/' });
    expect(root.publicUrl.href).toBe('https://mcp.example.com/');
    expect(root.mcpPath).toBe('/');
    expect(root.oauth.audience).toBe('https://mcp.example.com/');
  });

  it('allows http:// only for localhost and 127.0.0.1 (local test support)', () => {
    const local = loadHttpConfig({
      MCP_HTTP_PUBLIC_URL: 'http://127.0.0.1:4000/mcp',
      MCP_OAUTH_ISSUER: 'http://localhost:8080/issuer',
      MCP_OAUTH_JWKS_URI: 'http://127.0.0.1:8080/jwks.json',
      MCP_OAUTH_ALLOWED_SUBJECTS: 'user-1',
    });
    expect(local.publicUrl.href).toBe('http://127.0.0.1:4000/mcp');
    expect(local.oauth.issuer).toBe('http://localhost:8080/issuer');
    expect(local.oauth.jwksUri).toBe('http://127.0.0.1:8080/jwks.json');
  });

  it('parses explicit host, port, origins, rate limit, audience, jwks, subjects, scopes, and algorithms', () => {
    const config = loadHttpConfig({
      ...minimalEnv,
      MCP_HTTP_HOST: '0.0.0.0',
      MCP_HTTP_PORT: '8443',
      MCP_HTTP_ALLOWED_ORIGINS: 'localhost, 127.0.0.1, [::1]',
      MCP_HTTP_RATE_LIMIT_PER_MIN: '60',
      MCP_OAUTH_AUDIENCE: 'custom-aud-tag',
      MCP_OAUTH_JWKS_URI: 'https://tenant.example.com/.well-known/jwks.json',
      MCP_OAUTH_ALLOWED_SUBJECTS: 'user-1, user-2',
      MCP_OAUTH_REQUIRED_SCOPES: 'mcp:read, mcp:write',
      MCP_OAUTH_ALGORITHMS: 'RS256, ES256, EdDSA',
    });
    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(8443);
    expect(config.allowedOrigins).toEqual(['mcp.example.com', 'localhost', '127.0.0.1', '[::1]']);
    expect(config.rateLimitPerMin).toBe(60);
    expect(config.oauth).toEqual({
      issuer: 'https://tenant.example.com/',
      audience: 'custom-aud-tag',
      jwksUri: 'https://tenant.example.com/.well-known/jwks.json',
      allowedSubjects: ['user-1', 'user-2'],
      requiredScopes: ['mcp:read', 'mcp:write'],
      algorithms: ['RS256', 'ES256', 'EdDSA'],
      tokenSource: 'authorization',
    });
  });

  it('accepts space-separated MCP_OAUTH_REQUIRED_SCOPES and deduplicates publicUrl hostname in allowedOrigins', () => {
    const config = loadHttpConfig({
      ...minimalEnv,
      MCP_HTTP_ALLOWED_ORIGINS: 'mcp.example.com, localhost',
      MCP_OAUTH_REQUIRED_SCOPES: 'openid profile mcp:read',
    });
    expect(config.allowedOrigins).toEqual(['mcp.example.com', 'localhost']);
    expect(config.oauth.requiredScopes).toEqual(['openid', 'profile', 'mcp:read']);
  });

  it('accepts cloudflare-access token source with an explicit audience', () => {
    const { oauth } = loadHttpConfig({ ...minimalEnv, MCP_OAUTH_TOKEN_SOURCE: 'cloudflare-access', MCP_OAUTH_AUDIENCE: 'aud-tag' });
    expect(oauth.tokenSource).toBe('cloudflare-access');
    expect(oauth.audience).toBe('aud-tag');
  });

  it.each([
    ['missing MCP_HTTP_PUBLIC_URL', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: undefined }],
    ['non-https external MCP_HTTP_PUBLIC_URL', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'http://mcp.example.com/mcp' }],
    ['query in MCP_HTTP_PUBLIC_URL', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/mcp?a=1' }],
    ['fragment in MCP_HTTP_PUBLIC_URL', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/mcp#frag' }],
    ['credentials in MCP_HTTP_PUBLIC_URL', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://u:p@mcp.example.com/mcp' }],
    ['MCP_HTTP_PUBLIC_URL colliding with /healthz', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/healthz' }],
    ['MCP_HTTP_PUBLIC_URL colliding with /.well-known', { ...minimalEnv, MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/.well-known/mcp' }],
    ['port 0', { ...minimalEnv, MCP_HTTP_PORT: '0' }],
    ['port 65536', { ...minimalEnv, MCP_HTTP_PORT: '65536' }],
    ['non-numeric port', { ...minimalEnv, MCP_HTTP_PORT: 'abc' }],
    ['fractional port', { ...minimalEnv, MCP_HTTP_PORT: '3000.5' }],
    ['rate limit 0', { ...minimalEnv, MCP_HTTP_RATE_LIMIT_PER_MIN: '0' }],
    ['negative rate limit', { ...minimalEnv, MCP_HTTP_RATE_LIMIT_PER_MIN: '-5' }],
    ['non-numeric rate limit', { ...minimalEnv, MCP_HTTP_RATE_LIMIT_PER_MIN: 'fast' }],
    ['missing MCP_OAUTH_ISSUER', { ...minimalEnv, MCP_OAUTH_ISSUER: undefined }],
    ['non-https external MCP_OAUTH_ISSUER', { ...minimalEnv, MCP_OAUTH_ISSUER: 'http://tenant.example.com' }],
    ['query in MCP_OAUTH_ISSUER', { ...minimalEnv, MCP_OAUTH_ISSUER: 'https://tenant.example.com?x=1' }],
    ['fragment in MCP_OAUTH_ISSUER', { ...minimalEnv, MCP_OAUTH_ISSUER: 'https://tenant.example.com#x' }],
    ['non-https external MCP_OAUTH_JWKS_URI', { ...minimalEnv, MCP_OAUTH_JWKS_URI: 'http://tenant.example.com/jwks.json' }],
    ['query in MCP_OAUTH_JWKS_URI', { ...minimalEnv, MCP_OAUTH_JWKS_URI: 'https://tenant.example.com/jwks.json?a=1' }],
    ['missing MCP_OAUTH_ALLOWED_SUBJECTS', { ...minimalEnv, MCP_OAUTH_ALLOWED_SUBJECTS: undefined }],
    ['empty MCP_OAUTH_ALLOWED_SUBJECTS', { ...minimalEnv, MCP_OAUTH_ALLOWED_SUBJECTS: '   ' }],
    ['empty entry in MCP_OAUTH_ALLOWED_SUBJECTS', { ...minimalEnv, MCP_OAUTH_ALLOWED_SUBJECTS: 'user-1,,user-2' }],
    ['duplicate entry in MCP_OAUTH_ALLOWED_SUBJECTS', { ...minimalEnv, MCP_OAUTH_ALLOWED_SUBJECTS: 'user-1, user-1' }],
    ['alg none', { ...minimalEnv, MCP_OAUTH_ALGORITHMS: 'none' }],
    ['symmetric HS256', { ...minimalEnv, MCP_OAUTH_ALGORITHMS: 'HS256' }],
    ['symmetric HS512 with valid alg', { ...minimalEnv, MCP_OAUTH_ALGORITHMS: 'RS256,HS512' }],
    ['unknown algorithm', { ...minimalEnv, MCP_OAUTH_ALGORITHMS: 'RSA-OAEP' }],
    ['duplicate algorithm', { ...minimalEnv, MCP_OAUTH_ALGORITHMS: 'RS256,RS256' }],
    ['empty algorithm entry', { ...minimalEnv, MCP_OAUTH_ALGORITHMS: 'RS256,' }],
    ['invalid scope character (quote)', { ...minimalEnv, MCP_OAUTH_REQUIRED_SCOPES: 'mcp:"read"' }],
    ['invalid scope character (backslash)', { ...minimalEnv, MCP_OAUTH_REQUIRED_SCOPES: 'mcp\\read' }],
    ['origin with scheme', { ...minimalEnv, MCP_HTTP_ALLOWED_ORIGINS: 'https://localhost' }],
    ['origin with port', { ...minimalEnv, MCP_HTTP_ALLOWED_ORIGINS: 'localhost:6274' }],
    ['origin with path', { ...minimalEnv, MCP_HTTP_ALLOWED_ORIGINS: 'localhost/path' }],
    ['empty origin entry', { ...minimalEnv, MCP_HTTP_ALLOWED_ORIGINS: 'localhost,' }],
    ['blank host', { ...minimalEnv, MCP_HTTP_HOST: '   ' }],
    ['unknown token source', { ...minimalEnv, MCP_OAUTH_TOKEN_SOURCE: 'x-custom-header' }],
    ['blank token source', { ...minimalEnv, MCP_OAUTH_TOKEN_SOURCE: ' ' }],
    ['cloudflare-access without audience', { ...minimalEnv, MCP_OAUTH_TOKEN_SOURCE: 'cloudflare-access' }],
    [
      'cloudflare-access with required scopes',
      { ...minimalEnv, MCP_OAUTH_TOKEN_SOURCE: 'cloudflare-access', MCP_OAUTH_AUDIENCE: 'aud-tag', MCP_OAUTH_REQUIRED_SCOPES: 'mcp:read' },
    ],
    ['blank audience', { ...minimalEnv, MCP_OAUTH_AUDIENCE: '   ' }],
  ])('fails closed on %s', (_label, env) => {
    expect(() => loadHttpConfig(env)).toThrow();
  });
});

describe('isLoopbackHost', () => {
  it('recognizes loopback addresses and flags non-loopback bindings', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LOCALHOST')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
  });
});

describe('parseCli and describeHttpConfig', () => {
  it('parses stdio, http, check, and version flag combinations', () => {
    expect(parseCli([])).toBe('serve');
    expect(parseCli(['--check'])).toBe('check');
    expect(parseCli(['--http'])).toBe('serve-http');
    expect(parseCli(['--http', '--check'])).toBe('check-http');
    expect(parseCli(['--check', '--http'])).toBe('check-http');
    expect(parseCli(['--version'])).toBe('version');
    expect(parseCli(['--version', '--http'])).toBeUndefined();
    expect(parseCli(['--version', '--check'])).toBeUndefined();
    expect(parseCli(['--unknown'])).toBeUndefined();
  });

  it('summarizes HTTP and OAuth configuration for --http --check', () => {
    const http = loadHttpConfig({ ...minimalEnv, MCP_OAUTH_REQUIRED_SCOPES: 'mcp:read' });
    const lines = describeHttpConfig(http);
    const joined = lines.join('\n');
    expect(joined).toContain('127.0.0.1:3000');
    expect(joined).toContain('https://mcp.example.com/mcp');
    expect(joined).toContain('https://tenant.example.com/');
    expect(joined).toContain('discovery');
    expect(joined).toContain('auth0|owner-1');
    expect(joined).toContain('mcp:read');
    expect(joined).toContain('120/min');
    expect(joined).toContain('token=authorization');
  });
});
