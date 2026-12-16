export const ALLOWED_OAUTH_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
] as const;

export type AllowedOAuthAlgorithm = (typeof ALLOWED_OAUTH_ALGORITHMS)[number];

const ALLOWED_ALGORITHM_SET: ReadonlySet<string> = new Set(ALLOWED_OAUTH_ALGORITHMS);
// RFC 6749 §3.3 scope-token: %x21 / %x23-5B / %x5D-7E
const SCOPE_TOKEN_PATTERN = /^[\u0021\u0023-\u005B\u005D-\u007E]+$/;

export const OAUTH_TOKEN_SOURCES = ['authorization', 'cloudflare-access'] as const;

/**
 * Request header that carries the JWT: `Authorization: Bearer`, or the `Cf-Access-Jwt-Assertion`
 * that Cloudflare Access sends to the origin (the client itself only holds an opaque token).
 */
export type OAuthTokenSource = (typeof OAUTH_TOKEN_SOURCES)[number];

export interface OAuthConfig {
  /** Exact issuer string expected in JWT `iss` and discovery `issuer` (preserves trailing slash). */
  issuer: string;
  /** Expected JWT `aud` claim; defaults to the normalized `MCP_HTTP_PUBLIC_URL`. */
  audience: string;
  /** Explicit JWKS endpoint URL; discovered from `issuer` at startup when absent. */
  jwksUri?: string;
  /** Non-empty allowlist of JWT `sub` values permitted to call tools. */
  allowedSubjects: readonly string[];
  /** OAuth scopes every token must hold (empty means no scope requirement). */
  requiredScopes: readonly string[];
  /** Asymmetric JWS algorithms accepted during verification (never `none` or `HS*`). */
  algorithms: readonly AllowedOAuthAlgorithm[];
  /** The only header a token is read from; the other one is ignored. */
  tokenSource: OAuthTokenSource;
}

export interface HttpConfig {
  /** Normalized public MCP endpoint URL (trailing slash stripped for non-root paths). */
  publicUrl: URL;
  /** Normalized pathname of `publicUrl` (e.g. `/mcp` or `/`). */
  mcpPath: string;
  /** Listen bind host; defaults to `127.0.0.1`. */
  host: string;
  /** Listen TCP port (`1`..`65535`); defaults to `3000`. */
  port: number;
  /** Allowed `Origin` hostnames (port-agnostic); always includes `publicUrl.hostname`. */
  allowedOrigins: readonly string[];
  /** Process-wide maximum HTTP requests per minute (`/healthz` excluded). */
  rateLimitPerMin: number;
  oauth: OAuthConfig;
}

/** Returns true for loopback bind addresses (`127.0.0.1`, `::1`, `[::1]`, `localhost`). */
export function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === '127.0.0.1' || lower === '::1' || lower === '[::1]' || lower === 'localhost';
}

/** Validates an HTTPS URL (allowing HTTP only on loopback for local testing), rejecting credentials, query, and fragment. */
export function validateHttpsUrl(name: string, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.username || url.password) throw new Error(`${name} must not contain credentials`);
  if (url.search || url.hash) throw new Error(`${name} must not contain a query string or fragment`);
  const isLocalHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(`${name} must use https:// (http:// is allowed only for localhost or 127.0.0.1)`);
  }
  return url;
}

/** Reads and validates `--http` mode configuration from `env`, failing closed on any missing or invalid value. */
export function loadHttpConfig(env: Record<string, string | undefined>): HttpConfig {
  const rawPublicUrl = requireNonEmpty('MCP_HTTP_PUBLIC_URL', env.MCP_HTTP_PUBLIC_URL);
  const publicUrl = validateHttpsUrl('MCP_HTTP_PUBLIC_URL', rawPublicUrl);
  const normalizedPath = publicUrl.pathname.replace(/\/+$/, '') || '/';
  if (normalizedPath === '/healthz' || normalizedPath === '/.well-known' || normalizedPath.startsWith('/.well-known/')) {
    throw new Error('MCP_HTTP_PUBLIC_URL path must not collide with /healthz or /.well-known/*');
  }
  publicUrl.pathname = normalizedPath;

  const host = env.MCP_HTTP_HOST === undefined ? '127.0.0.1' : requireNonEmpty('MCP_HTTP_HOST', env.MCP_HTTP_HOST);
  const port = parseIntegerInRange('MCP_HTTP_PORT', env.MCP_HTTP_PORT, 3000, 1, 65_535);
  const rateLimitPerMin = parseIntegerInRange('MCP_HTTP_RATE_LIMIT_PER_MIN', env.MCP_HTTP_RATE_LIMIT_PER_MIN, 120, 1, Number.MAX_SAFE_INTEGER);
  const allowedOrigins = parseAllowedOrigins(publicUrl.hostname, env.MCP_HTTP_ALLOWED_ORIGINS);

  const issuer = requireNonEmpty('MCP_OAUTH_ISSUER', env.MCP_OAUTH_ISSUER);
  validateHttpsUrl('MCP_OAUTH_ISSUER', issuer);

  const audience =
    env.MCP_OAUTH_AUDIENCE === undefined ? publicUrl.href : requireNonEmpty('MCP_OAUTH_AUDIENCE', env.MCP_OAUTH_AUDIENCE);

  const jwksUri = env.MCP_OAUTH_JWKS_URI ? validateHttpsUrl('MCP_OAUTH_JWKS_URI', env.MCP_OAUTH_JWKS_URI.trim()).href : undefined;
  const allowedSubjects = parseUniqueList('MCP_OAUTH_ALLOWED_SUBJECTS', env.MCP_OAUTH_ALLOWED_SUBJECTS, true);
  const requiredScopes = parseRequiredScopes(env.MCP_OAUTH_REQUIRED_SCOPES);
  const algorithms = parseAlgorithms(env.MCP_OAUTH_ALGORITHMS);
  const tokenSource = parseTokenSource(env.MCP_OAUTH_TOKEN_SOURCE);
  if (tokenSource === 'cloudflare-access') {
    // The Access assertion has the application AUD tag as `aud` and carries no scopes, so the default
    // audience or any required scope would reject every request.
    if (env.MCP_OAUTH_AUDIENCE === undefined) {
      throw new Error('MCP_OAUTH_AUDIENCE is required when MCP_OAUTH_TOKEN_SOURCE is cloudflare-access');
    }
    if (requiredScopes.length > 0) {
      throw new Error('MCP_OAUTH_REQUIRED_SCOPES is not supported when MCP_OAUTH_TOKEN_SOURCE is cloudflare-access');
    }
  }

  return {
    publicUrl,
    mcpPath: normalizedPath,
    host,
    port,
    allowedOrigins,
    rateLimitPerMin,
    oauth: {
      issuer,
      audience,
      ...(jwksUri !== undefined ? { jwksUri } : {}),
      allowedSubjects,
      requiredScopes,
      algorithms,
      tokenSource,
    },
  };
}

function requireNonEmpty(name: string, raw: string | undefined): string {
  const value = raw?.trim() ?? '';
  if (value === '') throw new Error(`${name} is required`);
  return value;
}

function parseIntegerInRange(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseUniqueList(name: string, raw: string | undefined, required: boolean): string[] {
  if (raw === undefined || raw.trim() === '') {
    if (required) throw new Error(`${name} must contain at least one value`);
    return [];
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value === '') throw new Error(`${name} must not contain empty entries`);
    if (seen.has(value)) throw new Error(`${name} lists "${value}" twice`);
    seen.add(value);
    items.push(value);
  }
  return items;
}

function parseAllowedOrigins(publicHostname: string, raw: string | undefined): string[] {
  const origins = [publicHostname.toLowerCase()];
  if (raw === undefined || raw.trim() === '') return origins;
  const seen = new Set<string>(origins);
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value === '') throw new Error('MCP_HTTP_ALLOWED_ORIGINS must not contain empty entries');
    if (/[/\\\s]/.test(value) || value.includes('://')) {
      throw new Error('MCP_HTTP_ALLOWED_ORIGINS entries must be hostnames without scheme, port, or path');
    }
    let parsed: URL;
    try {
      parsed = new URL(`https://${value}`);
    } catch {
      throw new Error(`MCP_HTTP_ALLOWED_ORIGINS entry "${value}" is not a valid hostname`);
    }
    if (parsed.port !== '' || parsed.pathname !== '/' || parsed.hostname !== value.toLowerCase()) {
      throw new Error('MCP_HTTP_ALLOWED_ORIGINS entries must be hostnames without scheme, port, or path');
    }
    if (!seen.has(parsed.hostname)) {
      seen.add(parsed.hostname);
      origins.push(parsed.hostname);
    }
  }
  return origins;
}

function parseRequiredScopes(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const token of raw.trim().split(/[\s,]+/)) {
    if (!SCOPE_TOKEN_PATTERN.test(token)) {
      throw new Error(`MCP_OAUTH_REQUIRED_SCOPES entry "${token}" is not a valid OAuth scope token`);
    }
    if (!seen.has(token)) {
      seen.add(token);
      scopes.push(token);
    }
  }
  return scopes;
}

function parseTokenSource(raw: string | undefined): OAuthTokenSource {
  if (raw === undefined) return 'authorization';
  const source = OAUTH_TOKEN_SOURCES.find((candidate) => candidate === raw.trim());
  if (source === undefined) throw new Error(`MCP_OAUTH_TOKEN_SOURCE must be one of ${OAUTH_TOKEN_SOURCES.join(', ')}`);
  return source;
}

function parseAlgorithms(raw: string | undefined): AllowedOAuthAlgorithm[] {
  if (raw === undefined || raw.trim() === '') return [...ALLOWED_OAUTH_ALGORITHMS];
  const entries = parseUniqueList('MCP_OAUTH_ALGORITHMS', raw, true);
  for (const alg of entries) {
    if (!ALLOWED_ALGORITHM_SET.has(alg)) {
      throw new Error(
        `MCP_OAUTH_ALGORITHMS entry "${alg}" is not allowed; permitted asymmetric algorithms are ${ALLOWED_OAUTH_ALGORITHMS.join(', ')}`,
      );
    }
  }
  return entries as AllowedOAuthAlgorithm[];
}
