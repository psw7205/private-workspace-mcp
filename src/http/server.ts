import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
  validateOriginHeader,
} from '@modelcontextprotocol/server';

import type { AuditSink, HttpRejectionReason } from '../audit/audit-log.js';
import type { Config } from '../config/config.js';
import type { GitRunner } from '../git/runner.js';
import { createServerFactory, SERVER_NAME } from '../server/server.js';
import { createJwtAuthenticator } from './auth.js';
import { isLoopbackHost, type HttpConfig } from './config.js';
import { createRateLimiter } from './rate-limit.js';

const EXPOSED_CORS_HEADERS = 'WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version, Retry-After';
const ALLOWED_MCP_METHODS = 'GET, POST, DELETE, OPTIONS';
const ALLOWED_MCP_HEADERS =
  'Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Method, MCP-Name, Mcp-Session-Id, Last-Event-ID';

export interface HttpServerHandle {
  /** Bound local HTTP endpoint URL (e.g. `http://127.0.0.1:3000/mcp`). */
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

export interface StartHttpServerOptions {
  config: Config;
  http: HttpConfig;
  jwksUrl: URL;
  audit: AuditSink;
  git?: GitRunner;
  /** Internal test hook for ephemeral port `0` binding while env validation stays `1..65535`. */
  portOverride?: number;
  onerror?: (error: Error) => void;
}

/** Starts the Streamable HTTP + OAuth 2.0/2.1 Resource Server (ADR-009). */
export async function startHttpServer(options: StartHttpServerOptions): Promise<HttpServerHandle> {
  const { config, http, jwksUrl, audit, git } = options;
  const onerror = options.onerror ?? ((error: Error) => console.error(`${SERVER_NAME}: HTTP transport error: ${error.message}`));

  const maxRequestBodySize = Math.max(4_194_304, config.limits.maxWriteBytes + 1_048_576);
  const allowedHosts = buildAllowedHosts(http);
  const allowedOrigins = [...http.allowedOrigins];
  const rateLimiter = createRateLimiter(http.rateLimitPerMin);
  const authenticator = createJwtAuthenticator({ oauth: http.oauth, publicUrl: http.publicUrl, jwksUrl });
  const mcpHandler = createMcpHandler(createServerFactory(config, audit, git), {
    maxRequestBodySize,
    onerror,
  });
  // Mounted only AFTER security gates (Host, Rate Limit, Origin, JWT Auth) pass so unauthenticated
  // or disallowed requests never buffer bodies or trigger URL parse 500s on bad Host headers.
  const mcpNodeHandler = toNodeHandler(mcpHandler, { maxRequestBodySize, onerror });

  const protectedResourcePath =
    http.mcpPath === '/' ? '/.well-known/oauth-protected-resource' : `/.well-known/oauth-protected-resource${http.mcpPath}`;
  const protectedResourceMetadata = {
    resource: http.publicUrl.href,
    authorization_servers: [http.oauth.issuer],
    bearer_methods_supported: ['header'],
    ...(http.oauth.requiredScopes.length > 0 ? { scopes_supported: [...http.oauth.requiredScopes] } : {}),
    resource_name: SERVER_NAME,
  };

  const auditReject = (
    status: 401 | 403 | 429 | 503,
    reason: HttpRejectionReason,
    method: string,
    path: string,
    identity?: { subject?: string; clientId?: string },
  ) => {
    audit({
      event: 'http_rejected',
      timestamp: new Date().toISOString(),
      status,
      reason,
      method,
      path,
      ...(identity?.subject !== undefined ? { subject: identity.subject } : {}),
      ...(identity?.clientId !== undefined ? { client_id: identity.clientId } : {}),
    });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const pathname = extractPathname(req.url);
    const headerRequest = buildHeaderOnlyRequest(req, pathname);

    // 1. Host header validation (DNS rebinding defense; runs before URL construction with Host).
    const hostRejected = hostHeaderValidationResponse(headerRequest, allowedHosts);
    if (hostRejected !== undefined) {
      auditReject(403, 'invalid_host', method, pathname);
      await writeWebResponse(res, hostRejected);
      return;
    }

    // 2. Public health probe (excluded from rate limiting and auth; never reveals host paths).
    if (pathname === '/healthz') {
      if (method === 'GET' || method === 'HEAD') {
        const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
        await writeWebResponse(
          res,
          method === 'HEAD' ? new Response(null, { status: 200, headers }) : Response.json({ status: 'ok' }, { status: 200, headers }),
        );
        return;
      }
      await writeWebResponse(res, Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { Allow: 'GET, HEAD' } }));
      return;
    }

    // 3. Process-wide rate limit.
    const limit = rateLimiter.check();
    if (!limit.allowed) {
      auditReject(429, 'rate_limited', method, pathname);
      const tooMany = Response.json(
        { error: 'too_many_requests', error_description: 'rate limit exceeded' },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
      );
      await writeWebResponse(res, pathname === http.mcpPath ? attachCorsIfAllowed(tooMany, headerRequest, allowedOrigins) : tooMany);
      return;
    }

    // 4. RFC 9728 Protected Resource Metadata (path-aware + root fallback).
    if (pathname === protectedResourcePath || pathname === '/.well-known/oauth-protected-resource') {
      await writeWebResponse(res, serveProtectedResourceMetadata(headerRequest, protectedResourceMetadata));
      return;
    }

    // 5. Reject unknown routes.
    if (pathname !== http.mcpPath) {
      await writeWebResponse(res, Response.json({ error: 'not_found' }, { status: 404 }));
      return;
    }

    // 6. Origin validation (non-browser clients omit Origin and pass; disallowed browser origins fail 403 without CORS).
    const originRejected = originValidationResponse(headerRequest, allowedOrigins);
    if (originRejected !== undefined) {
      auditReject(403, 'invalid_origin', method, pathname);
      await writeWebResponse(res, originRejected);
      return;
    }

    // 7. CORS preflight on <mcpPath>; Origin-less OPTIONS is not a preflight (405).
    const allowedOrigin = getAllowedOrigin(headerRequest, allowedOrigins);
    if (method === 'OPTIONS') {
      if (allowedOrigin === undefined) {
        await writeWebResponse(res, Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { Allow: 'GET, POST, DELETE' } }));
        return;
      }
      await writeWebResponse(
        res,
        new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': allowedOrigin,
            Vary: 'Origin',
            'Access-Control-Allow-Methods': ALLOWED_MCP_METHODS,
            'Access-Control-Allow-Headers': ALLOWED_MCP_HEADERS,
            'Access-Control-Max-Age': '600',
          },
        }),
      );
      return;
    }

    // 8. Bearer JWT authentication + subject allowlist + required scopes.
    const auth = await authenticator.authenticate(headerRequest);
    if (!auth.ok) {
      auditReject(auth.status, auth.reason, method, pathname, { subject: auth.subject, clientId: auth.clientId });
      await writeWebResponse(res, attachCorsIfAllowed(auth.response, headerRequest, allowedOrigins));
      return;
    }

    // 9. Attach CORS headers for allowed browser origins BEFORE toNodeHandler so 413 body-limit
    // responses and MCP/SSE responses alike carry consistent CORS headers.
    if (allowedOrigin !== undefined) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS);
    }

    const authenticatedReq = req as IncomingMessage & NodeIncomingMessageLike;
    authenticatedReq.auth = auth.authInfo;
    await mcpNodeHandler(authenticatedReq, res);
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      onerror(error instanceof Error ? error : new Error(String(error)));
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_server_error' }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 60_000;
  server.requestTimeout = Math.max(30_000, config.limits.requestTimeoutMs + 10_000);

  const listenPort = options.portOverride ?? http.port;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, http.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const boundHost = formatHostForUrl(http.host);
  const url = `http://${boundHost}:${address.port}${http.mcpPath}`;

  let closed = false;
  return {
    url,
    host: http.host,
    port: address.port,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await Promise.allSettled([
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeIdleConnections();
        }),
        mcpHandler.close(),
      ]);
    },
  };
}

function buildHeaderOnlyRequest(req: IncomingMessage, pathname: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return new Request(`http://localhost${pathname}`, { method: req.method ?? 'GET', headers });
}

function extractPathname(rawUrl: string | undefined): string {
  const pathPart = (rawUrl ?? '/').split('?', 1)[0] ?? '/';
  const normalized = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  return normalized.replace(/\/+$/, '') || '/';
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body === null) {
    res.end();
    return;
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(buffer);
}

function buildAllowedHosts(http: HttpConfig): string[] {
  const hosts = new Set<string>([http.publicUrl.hostname.toLowerCase()]);
  if (isLoopbackHost(http.host)) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
    hosts.add('[::1]');
  } else {
    hosts.add(formatHostForUrl(http.host).toLowerCase());
  }
  return [...hosts];
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function serveProtectedResourceMetadata(request: Request, metadata: Record<string, unknown>): Response {
  const allowedMethods = 'GET, HEAD, OPTIONS';
  if (request.method === 'OPTIONS') {
    const requestedHeaders = request.headers.get('access-control-request-headers');
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': allowedMethods,
        ...(requestedHeaders !== null ? { 'Access-Control-Allow-Headers': requestedHeaders, Vary: 'Access-Control-Request-Headers' } : {}),
      },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json(
      { error: 'method_not_allowed' },
      { status: 405, headers: { Allow: allowedMethods, 'Access-Control-Allow-Origin': '*' } },
    );
  }
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300',
  };
  return request.method === 'HEAD' ? new Response(null, { status: 200, headers }) : Response.json(metadata, { status: 200, headers });
}

function getAllowedOrigin(request: Request, allowedOrigins: string[]): string | undefined {
  const origin = request.headers.get('origin');
  if (origin === null || origin === '') return undefined;
  return validateOriginHeader(origin, allowedOrigins).ok ? origin : undefined;
}

function attachCorsIfAllowed(response: Response, request: Request, allowedOrigins: string[]): Response {
  const origin = getAllowedOrigin(request, allowedOrigins);
  if (origin === undefined) return response;

  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.append('Vary', 'Origin');
  headers.set('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
