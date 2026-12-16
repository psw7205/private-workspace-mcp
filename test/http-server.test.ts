import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, StreamableHTTPClientTransport, type ClientOptions } from '@modelcontextprotocol/client';
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuditEntry } from '../src/audit/audit-log.js';
import { loadConfig } from '../src/config/config.js';
import { loadHttpConfig } from '../src/http/config.js';
import { startHttpServer, type HttpServerHandle } from '../src/http/server.js';
import { createFixture, expectNoHostPath, FAKE_CREDENTIALS, type Fixture } from './helpers.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverArgs = process.env.TEST_SERVER_ENTRY
  ? [path.resolve(projectRoot, process.env.TEST_SERVER_ENTRY)]
  : ['--import', 'tsx', path.join(projectRoot, 'src/index.ts')];

interface TestIdp {
  issuer: string;
  jwksUrl: URL;
  sign: (claims: Record<string, unknown>) => Promise<string>;
  close: () => Promise<void>;
}

async function startTestIdp(): Promise<TestIdp> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-rs-1', alg: 'RS256', use: 'sig' };
  let issuer = '';
  let jwksHref = '';

  const server: Server = createServer((req, res) => {
    if (req.url === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ issuer, jwks_uri: jwksHref }));
      return;
    }
    if (req.url === '/jwks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}/`;
  jwksHref = `http://127.0.0.1:${port}/jwks.json`;

  return {
    issuer,
    jwksUrl: new URL(jwksHref),
    sign: (claims) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'test-rs-1' })
        .setExpirationTime('5m')
        .sign(privateKey as CryptoKey),
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

/** Sends a raw HTTP request with an arbitrary Host header (undici fetch blocks overriding Host). */
/** With `holdBody`, sends `body` but never finishes the request, so only a server that answers early gets to respond. */
function rawHttpRequest(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string; holdBody?: boolean },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: options.method, path: options.path, headers: options.headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
          if (options.holdBody) req.destroy();
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    if (!options.holdBody) req.end();
  });
}

type ToolText = { content: Array<{ type: string; text?: string }>; isError?: boolean };
function parseText(result: unknown): any {
  const text = (result as ToolText).content[0]?.text;
  if (text === undefined) throw new Error('tool result has no text content');
  return JSON.parse(text);
}

describe('Streamable HTTP server', () => {
  let fixture: Fixture;
  let idp: TestIdp;
  let handle: HttpServerHandle;
  const auditRecords: AuditEntry[] = [];
  const publicUrl = 'https://mcp.example.com/mcp';

  beforeAll(async () => {
    fixture = await createFixture();
    await writeFile(path.join(fixture.root, 'hello.txt'), 'hello from http\n');
    await writeFile(path.join(fixture.root, '.env'), 'SECRET=top\n');
    await writeFile(path.join(fixture.root, 'leak.txt'), `token=${FAKE_CREDENTIALS.github}\n`);
    idp = await startTestIdp();

    const config = await loadConfig({ WORKSPACE_ROOT: fixture.root });
    const http = loadHttpConfig({
      MCP_HTTP_PUBLIC_URL: publicUrl,
      MCP_HTTP_ALLOWED_ORIGINS: 'localhost',
      MCP_OAUTH_ISSUER: idp.issuer,
      MCP_OAUTH_ALLOWED_SUBJECTS: 'auth0|owner-1',
      MCP_OAUTH_REQUIRED_SCOPES: 'mcp:read',
    });
    handle = await startHttpServer({
      config,
      http,
      jwksUrl: idp.jwksUrl,
      audit: (entry) => auditRecords.push(entry),
      portOverride: 0,
    });
  });

  afterAll(async () => {
    await handle?.close();
    await idp?.close();
    await fixture?.cleanup();
  });

  it('serves RFC 9728 Protected Resource Metadata on path-aware and root well-known paths with CORS', async () => {
    for (const wellKnown of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const res = await fetch(`http://127.0.0.1:${handle.port}${wellKnown}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(await res.json()).toEqual({
        resource: publicUrl,
        authorization_servers: [idp.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:read'],
        resource_name: 'private-workspace-mcp',
      });
    }

    const preflight = await fetch(`http://127.0.0.1:${handle.port}/.well-known/oauth-protected-resource/mcp`, {
      method: 'OPTIONS',
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

    const post = await fetch(`http://127.0.0.1:${handle.port}/.well-known/oauth-protected-resource/mcp`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toContain('GET');
  });

  it('serves /healthz without auth and returns 404 on unknown paths', async () => {
    const health = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
    expect(health.status).toBe(200);
    const healthBody = await health.text();
    expect(JSON.parse(healthBody)).toEqual({ status: 'ok' });
    expectNoHostPath(healthBody, fixture);

    const postHealth = await fetch(`http://127.0.0.1:${handle.port}/healthz`, { method: 'POST' });
    expect(postHealth.status).toBe(405);

    const unknown = await fetch(`http://127.0.0.1:${handle.port}/unknown`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not_found' });
  });

  it('rejects disallowed and malformed Host headers and disallowed Origin headers with 403 and audits them', async () => {
    const badHost = await rawHttpRequest(handle.port, { method: 'POST', path: '/mcp', headers: { host: 'evil.example' } });
    expect(badHost.status).toBe(403);

    // Malformed Host (invalid port) must return 403 invalid_host, never 500 from URL parsing.
    const malformedHost = await rawHttpRequest(handle.port, { method: 'POST', path: '/mcp', headers: { host: 'foo:bar' } });
    expect(malformedHost.status).toBe(403);

    const badOrigin = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get('access-control-allow-origin')).toBeNull();

    expect(auditRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'http_rejected', status: 403, reason: 'invalid_host', path: '/mcp' }),
        expect.objectContaining({ event: 'http_rejected', status: 403, reason: 'invalid_origin', path: '/mcp' }),
      ]),
    );
  });

  it('handles CORS preflight (including 2026-07-28 headers), exposes WWW-Authenticate on 401 for allowed Origin, and returns 405 for Origin-less OPTIONS', async () => {
    const preflight = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:6274' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:6274');
    expect(preflight.headers.get('vary')).toContain('Origin');
    const allowedHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
    expect(allowedHeaders).toContain('Authorization');
    expect(allowedHeaders).toContain('MCP-Method');
    expect(allowedHeaders).toContain('MCP-Name');
    expect(allowedHeaders).toContain('Last-Event-ID');

    const unauth = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:6274', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('access-control-allow-origin')).toBe('http://localhost:6274');
    expect(unauth.headers.get('vary')).toContain('Origin');
    expect(unauth.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
    expect(unauth.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    );

    const noOriginOptions = await fetch(`http://127.0.0.1:${handle.port}/mcp`, { method: 'OPTIONS' });
    expect(noOriginOptions.status).toBe(405);
    expect(noOriginOptions.headers.get('allow')).toContain('POST');
  });

  it('rejects oversized unauthenticated POST with 401 before buffering body, and attaches CORS on authenticated 413', async () => {
    const declaredLength = String(4_194_304 + 1024);

    // Unauthenticated oversized request must fail auth (401), not 413.
    const unauthHuge = await rawHttpRequest(handle.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        host: `127.0.0.1:${handle.port}`,
        'content-type': 'application/json',
        'content-length': declaredLength,
      },
      body: 'x',
      holdBody: true,
    });
    expect(unauthHuge.status).toBe(401);

    // Authenticated oversized request from an allowed Origin must return 413 WITH CORS headers.
    const token = await idp.sign({
      iss: idp.issuer,
      aud: publicUrl,
      sub: 'auth0|owner-1',
      azp: 'browser-inspector',
      scope: 'mcp:read',
    });
    const authHuge = await rawHttpRequest(handle.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: 'http://localhost:6274',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'content-length': declaredLength,
      },
      body: 'x',
      holdBody: true,
    });
    expect(authHuge.status).toBe(413);
    expect(authHuge.headers['access-control-allow-origin']).toBe('http://localhost:6274');
    expect(String(authHuge.headers['vary'] ?? '')).toContain('Origin');
    expect(String(authHuge.headers['access-control-expose-headers'] ?? '')).toContain('WWW-Authenticate');
  });

  it('enforces global rate limit (excluding /healthz) and attaches CORS only for allowed origins', async () => {
    const config = await loadConfig({ WORKSPACE_ROOT: fixture.root });
    const http = loadHttpConfig({
      MCP_HTTP_PUBLIC_URL: publicUrl,
      MCP_HTTP_ALLOWED_ORIGINS: 'localhost',
      MCP_HTTP_RATE_LIMIT_PER_MIN: '2',
      MCP_OAUTH_ISSUER: idp.issuer,
      MCP_OAUTH_ALLOWED_SUBJECTS: 'auth0|owner-1',
    });
    const limitedAudit: AuditEntry[] = [];
    const limited = await startHttpServer({
      config,
      http,
      jwksUrl: idp.jwksUrl,
      audit: (entry) => limitedAudit.push(entry),
      portOverride: 0,
    });
    try {
      // /healthz does not count toward rate limit.
      for (let i = 0; i < 4; i++) {
        expect((await fetch(`http://127.0.0.1:${limited.port}/healthz`)).status).toBe(200);
      }
      // First 2 requests pass rate limit (401 because no token).
      expect((await fetch(`http://127.0.0.1:${limited.port}/mcp`, { method: 'POST' })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${limited.port}/mcp`, { method: 'POST' })).status).toBe(401);
      // 3rd request hits 429; allowed Origin gets CORS headers, disallowed Origin does not.
      const limitedAllowed = await fetch(`http://127.0.0.1:${limited.port}/mcp`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:6274' },
      });
      expect(limitedAllowed.status).toBe(429);
      expect(Number(limitedAllowed.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(limitedAllowed.headers.get('access-control-allow-origin')).toBe('http://localhost:6274');
      expect(limitedAllowed.headers.get('access-control-expose-headers')).toContain('Retry-After');

      const limitedDisallowed = await fetch(`http://127.0.0.1:${limited.port}/mcp`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      });
      expect(limitedDisallowed.status).toBe(429);
      expect(limitedDisallowed.headers.get('access-control-allow-origin')).toBeNull();

      expect(limitedAudit).toEqual(
        expect.arrayContaining([expect.objectContaining({ event: 'http_rejected', status: 429, reason: 'rate_limited' })]),
      );
    } finally {
      await limited.close();
    }
  });

  async function connectMcp(token: string, versionNegotiation?: ClientOptions['versionNegotiation']) {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client(
      { name: 'pwmcp-http-test', version: '0.0.0' },
      versionNegotiation ? { versionNegotiation } : undefined,
    );
    await client.connect(transport);
    return { client, transport };
  }

  it.each([
    ['legacy (2025-era)', undefined, 'legacy'],
    ['modern (2026-07-28)', { mode: { pin: '2026-07-28' } } as ClientOptions['versionNegotiation'], 'modern'],
  ] as const)('serves tools and security boundaries over Streamable HTTP (%s) and audits subject/client_id', async (_label, negotiation, expectedEra) => {
    const token = await idp.sign({
      iss: idp.issuer,
      aud: publicUrl,
      sub: 'auth0|owner-1',
      azp: 'gemini-web',
      scope: 'mcp:read',
    });
    const before = auditRecords.length;
    const { client, transport } = await connectMcp(token, negotiation);
    try {
      expect(client.getProtocolEra()).toBe(expectedEra);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('read_file');

      const info = parseText(await client.callTool({ name: 'get_workspace_info', arguments: {} }));
      expect(info.mode).toBe('read-only');
      expectNoHostPath(JSON.stringify(info), fixture);

      const read = parseText(await client.callTool({ name: 'read_file', arguments: { path: 'hello.txt' } }));
      expect(read.content).toBe('hello from http\n');

      const denied = parseText(await client.callTool({ name: 'read_file', arguments: { path: '.env' } }));
      expect(denied.error.code).toBe('PATH_BLOCKED');

      const escaped = parseText(await client.callTool({ name: 'read_file', arguments: { path: '../outside.txt' } }));
      expect(escaped.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
      expectNoHostPath(JSON.stringify(escaped), fixture);

      const contentBlocked = parseText(await client.callTool({ name: 'read_file', arguments: { path: 'leak.txt' } }));
      expect(contentBlocked.error.code).toBe('PATH_BLOCKED');

      const writeDenied = parseText(await client.callTool({ name: 'write_file', arguments: { path: 'new.txt', content: 'x' } }));
      expect(writeDenied.error.code).toBe('READ_ONLY');

      const recent = auditRecords.slice(before);
      expect(recent.some((r) => r.event === 'tool_call' && r.tool === 'read_file' && r.subject === 'auth0|owner-1' && r.client_id === 'gemini-web')).toBe(true);
      expect(JSON.stringify(recent)).not.toContain(token);
    } finally {
      await client.close();
      await transport.close();
    }
  });
});

describe('CLI --http and --http --check', () => {
  let fixture: Fixture;
  let idp: TestIdp;

  beforeAll(async () => {
    fixture = await createFixture();
    idp = await startTestIdp();
  });

  afterAll(async () => {
    await idp.close();
    await fixture.cleanup();
  });

  async function runCli(args: string[], env: Record<string, string>) {
    const child = spawn(process.execPath, [...serverArgs, ...args], {
      cwd: projectRoot,
      env: { ...getDefaultEnvironment(), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = (await once(child, 'close')) as [number | null];
    return { code, stdout, stderr };
  }

  it('--http --check validates offline without touching the IdP and fails closed when required env is missing', async () => {
    const ok = await runCli(['--http', '--check'], {
      WORKSPACE_ROOT: fixture.root,
      MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/mcp',
      MCP_OAUTH_ISSUER: 'https://unreachable.invalid/',
      MCP_OAUTH_ALLOWED_SUBJECTS: 'auth0|owner-1',
    });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toBe('');
    expect(ok.stderr).toContain('configuration OK');
    expect(ok.stderr).toContain('https://mcp.example.com/mcp');
    expect(ok.stderr).toContain('https://unreachable.invalid/');

    const bad = await runCli(['--http', '--check'], { WORKSPACE_ROOT: fixture.root });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('MCP_HTTP_PUBLIC_URL');

    const nonLoopback = await runCli(['--http', '--check'], {
      WORKSPACE_ROOT: fixture.root,
      MCP_HTTP_HOST: '0.0.0.0',
      MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/mcp',
      MCP_OAUTH_ISSUER: 'https://unreachable.invalid/',
      MCP_OAUTH_ALLOWED_SUBJECTS: 'auth0|owner-1',
    });
    expect(nonLoopback.code).toBe(0);
    expect(nonLoopback.stderr).toContain('warning: MCP_HTTP_HOST="0.0.0.0" binds a non-loopback address');
  });

  it('--http stays alive with stdin ignored (immediate EOF) and shuts down cleanly on SIGTERM', async () => {
    // Pick a free ephemeral port by binding and closing a probe server.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const child: ChildProcess = spawn(process.execPath, [...serverArgs, '--http'], {
      cwd: projectRoot,
      env: {
        ...getDefaultEnvironment(),
        WORKSPACE_ROOT: fixture.root,
        MCP_HTTP_HOST: '127.0.0.1',
        MCP_HTTP_PORT: String(port),
        MCP_HTTP_PUBLIC_URL: `http://127.0.0.1:${port}/mcp`,
        MCP_OAUTH_ISSUER: idp.issuer,
        MCP_OAUTH_ALLOWED_SUBJECTS: 'auth0|owner-1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not start; stderr=${stderr}`)), 10_000);
        child.stderr?.on('data', () => {
          if (stderr.includes('listening on http://')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`server exited early with code ${code}; stderr=${stderr}`));
        });
      });

      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(health.status).toBe(200);
      expect(stdout).toBe('');

      const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST' });
      expect(unauth.status).toBe(401);

      if (process.platform !== 'win32') {
        child.kill('SIGTERM');
        const [code] = (await once(child, 'close')) as [number | null];
        expect(code).toBe(0);
      }
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });
});
