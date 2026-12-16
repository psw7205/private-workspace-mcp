import {
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';

import { validateHttpsUrl, type OAuthConfig, type OAuthTokenSource } from './config.js';

const CLOCK_TOLERANCE_SECONDS = 30;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_JWKS_COOLDOWN_MS = 30_000;
const DEFAULT_JWKS_CACHE_MAX_AGE_MS = 600_000;
const DEFAULT_JWKS_TIMEOUT_MS = 5_000;

export type AuthFailureReason =
  | 'missing_token'
  | 'invalid_token'
  | 'jwks_unavailable'
  | 'subject_not_allowed'
  | 'insufficient_scope';

export type AuthOutcome =
  | { ok: true; authInfo: AuthInfo; subject: string }
  | {
      ok: false;
      response: Response;
      status: 401 | 403 | 503;
      reason: AuthFailureReason;
      subject?: string;
      clientId?: string;
    };

export interface JwtAuthenticator {
  authenticate(request: Request): Promise<AuthOutcome>;
  readonly resourceMetadataUrl: string;
}

export interface CreateJwtAuthenticatorOptions {
  oauth: OAuthConfig;
  publicUrl: URL;
  jwksUrl: URL;
  cooldownDurationMs?: number;
  cacheMaxAgeMs?: number;
  timeoutDurationMs?: number;
}

/**
 * Resolves the JWKS endpoint at startup: returns `oauth.jwksUri` directly when configured,
 * otherwise queries OIDC discovery and falls back to RFC 8414 Authorization Server Metadata.
 * Fails closed on issuer mismatch (mix-up defense), invalid `jwks_uri`, or unreachable IdP.
 */
export async function resolveJwksUri(
  oauth: Pick<OAuthConfig, 'issuer' | 'jwksUri'>,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<URL> {
  if (oauth.jwksUri !== undefined) return validateHttpsUrl('MCP_OAUTH_JWKS_URI', oauth.jwksUri);

  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const issuerUrl = new URL(oauth.issuer);
  const trimmedPath = issuerUrl.pathname.replace(/\/+$/, '');
  const candidates = [
    `${issuerUrl.origin}${trimmedPath}/.well-known/openid-configuration`,
    `${issuerUrl.origin}/.well-known/oauth-authorization-server${trimmedPath}`,
  ];

  let lastReason = 'no discovery endpoint responded';
  for (const candidate of candidates) {
    let response: Response;
    try {
      response = await fetchImpl(candidate, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastReason = error instanceof Error ? error.message : 'network error';
      continue;
    }
    if (!response.ok) {
      lastReason = `HTTP ${response.status}`;
      continue;
    }

    let metadata: unknown;
    try {
      metadata = await response.json();
    } catch {
      lastReason = 'invalid JSON in discovery document';
      continue;
    }
    if (metadata === null || typeof metadata !== 'object') {
      lastReason = 'discovery document is not a JSON object';
      continue;
    }

    const { issuer, jwks_uri: jwksUri } = metadata as Record<string, unknown>;
    // Exact issuer match defends against authorization server mix-up; do not fall through on mismatch.
    if (issuer !== oauth.issuer) {
      throw new Error(`OAuth discovery issuer mismatch: expected "${oauth.issuer}"`);
    }
    if (typeof jwksUri !== 'string' || jwksUri.trim() === '') {
      throw new Error('OAuth discovery document does not contain a valid jwks_uri');
    }
    return validateHttpsUrl('discovered jwks_uri', jwksUri.trim());
  }

  throw new Error(`failed to discover jwks_uri from MCP_OAUTH_ISSUER (${lastReason})`);
}

/** Creates the per-request JWT authenticator for `--http` mode (ADR-009 §4.4). */
export function createJwtAuthenticator(options: CreateJwtAuthenticatorOptions): JwtAuthenticator {
  const { oauth, publicUrl, jwksUrl } = options;
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(publicUrl);
  const allowedSubjects = new Set(oauth.allowedSubjects);
  const algorithms = [...oauth.algorithms];
  const requiredScopes = [...oauth.requiredScopes];

  const jwks = createRemoteJWKSet(jwksUrl, {
    cooldownDuration: options.cooldownDurationMs ?? DEFAULT_JWKS_COOLDOWN_MS,
    cacheMaxAge: options.cacheMaxAgeMs ?? DEFAULT_JWKS_CACHE_MAX_AGE_MS,
    timeoutDuration: options.timeoutDurationMs ?? DEFAULT_JWKS_TIMEOUT_MS,
  });

  return {
    resourceMetadataUrl,
    async authenticate(request: Request): Promise<AuthOutcome> {
      const token = readToken(request.headers, oauth.tokenSource);
      if (token === undefined) {
        return {
          ok: false,
          status: 401,
          reason: 'missing_token',
          response: bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'Missing bearer token'), {
            resourceMetadataUrl,
          }),
        };
      }

      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, jwks, {
          issuer: oauth.issuer,
          audience: oauth.audience,
          algorithms,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        }));
      } catch (error) {
        if (isTokenRejectionError(error)) {
          return {
            ok: false,
            status: 401,
            reason: 'invalid_token',
            response: bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired token'), {
              resourceMetadataUrl,
            }),
          };
        }
        return {
          ok: false,
          status: 503,
          reason: 'jwks_unavailable',
          response: Response.json(
            {
              error: 'temporarily_unavailable',
              error_description: 'authentication service temporarily unavailable',
            },
            { status: 503, headers: { 'Retry-After': '5' } },
          ),
        };
      }

      const subject = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : undefined;
      const expiresAt = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined;
      if (subject === undefined || expiresAt === undefined) {
        return {
          ok: false,
          status: 401,
          reason: 'invalid_token',
          response: bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'Token missing required claims'), {
            resourceMetadataUrl,
          }),
        };
      }

      const clientId = extractClientId(payload, subject);

      // Evaluate subject allowlist BEFORE required scopes so unauthorized users never learn required scopes
      // and receive 403 access_denied rather than triggering a 401 re-auth loop (ADR-009 §4.4).
      if (!allowedSubjects.has(subject)) {
        return {
          ok: false,
          status: 403,
          reason: 'subject_not_allowed',
          subject,
          clientId,
          response: Response.json(
            { error: 'access_denied', error_description: 'subject is not allowed' },
            { status: 403 },
          ),
        };
      }

      const scopes = extractScopes(payload);
      if (requiredScopes.length > 0) {
        const granted = new Set(scopes);
        if (!requiredScopes.every((scope) => granted.has(scope))) {
          return {
            ok: false,
            status: 403,
            reason: 'insufficient_scope',
            subject,
            clientId,
            response: bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InsufficientScope, 'Insufficient scope'), {
              requiredScopes,
              resourceMetadataUrl,
            }),
          };
        }
      }

      const authInfo: AuthInfo = {
        token,
        clientId,
        scopes,
        expiresAt,
        extra: { subject },
      };
      return { ok: true, authInfo, subject };
    },
  };
}

function readToken(headers: Headers, source: OAuthTokenSource): string | undefined {
  if (source === 'authorization') return parseBearerToken(headers.get('authorization'));
  return headers.get('cf-access-jwt-assertion')?.trim() || undefined;
}

function parseBearerToken(header: string | null): string | undefined {
  if (header === null || header.includes(',')) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function isTokenRejectionError(error: unknown): boolean {
  return (
    error instanceof joseErrors.JWTExpired ||
    error instanceof joseErrors.JWTClaimValidationFailed ||
    error instanceof joseErrors.JWTInvalid ||
    error instanceof joseErrors.JWSSignatureVerificationFailed ||
    error instanceof joseErrors.JWSInvalid ||
    error instanceof joseErrors.JWKSNoMatchingKey ||
    error instanceof joseErrors.JWKSMultipleMatchingKeys ||
    error instanceof joseErrors.JOSEAlgNotAllowed ||
    error instanceof joseErrors.JOSENotSupported ||
    error instanceof joseErrors.JWKInvalid
  );
}

function extractClientId(payload: JWTPayload, fallbackSub: string): string {
  for (const candidate of [payload.azp, payload.client_id]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return fallbackSub;
}

function extractScopes(payload: JWTPayload): string[] {
  const scopes: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (value !== '' && !seen.has(value)) {
      seen.add(value);
      scopes.push(value);
    }
  };
  if (typeof payload.scope === 'string') {
    for (const token of payload.scope.trim().split(/\s+/)) add(token);
  }
  if (Array.isArray(payload.scp)) {
    for (const entry of payload.scp) {
      if (typeof entry === 'string') add(entry.trim());
    }
  }
  return scopes;
}
