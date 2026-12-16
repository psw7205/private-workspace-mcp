import { parseArgs } from 'node:util';

import type { Config } from './config/config.js';
import type { GitInstallation } from './git/runner.js';
import type { HttpConfig } from './http/config.js';
import { DEFAULT_DENY_PATTERNS } from './policy/deny-list.js';
import { SERVER_BUILD, SERVER_NAME, SERVER_VERSION } from './server/server.js';

export type CliCommand = 'serve' | 'check' | 'serve-http' | 'check-http' | 'version';

/** How the startup line and `--check` name this process: the build is semver build metadata after `+` (M84). */
export const SERVER_LABEL = `${SERVER_NAME} ${SERVER_VERSION}+${SERVER_BUILD}`;

export const USAGE = `Usage: ${SERVER_NAME} [--http] [--check] | --version
  (no flag)       serve MCP over stdio using WORKSPACE_* environment variables
  --http          serve MCP over Streamable HTTP using WORKSPACE_*, MCP_HTTP_*, and MCP_OAUTH_* variables
  --check         validate the configuration, print a summary to stderr, and exit (combine with --http for HTTP mode)
  --version       print the server version and exit`;

/** Returns undefined for unknown flags or invalid combinations, so typos fail instead of serving. */
export function parseCli(args: string[]): CliCommand | undefined {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { check: { type: 'boolean' }, http: { type: 'boolean' }, version: { type: 'boolean' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return undefined;
  }
  if (values.version) return values.check || values.http ? undefined : 'version';
  if (values.http) return values.check ? 'check-http' : 'serve-http';
  if (values.check) return 'check';
  return args.length === 0 ? 'serve' : undefined;
}

/**
 * Operator-facing summary for `--check`. It goes to the operator's own stderr, not to an
 * MCP client, so canonical roots and the audit path are shown (M47). Only `Config` fields
 * are printed, never raw environment values.
 */
export function describeConfig(config: Config, git?: GitInstallation): string[] {
  const { limits, audit } = config;
  const extra = config.denyPatterns.slice(DEFAULT_DENY_PATTERNS.length);
  return [
    `${SERVER_LABEL}: configuration OK (${config.multi ? 'WORKSPACE_ROOTS' : 'WORKSPACE_ROOT'})`,
    ...config.workspaces.map(({ name, mode, root }) => `workspace "${name}" ${mode} ${root}`),
    `limits: max_read_bytes=${limits.maxReadBytes} max_write_bytes=${limits.maxWriteBytes} ` +
      `max_directory_entries=${limits.maxDirectoryEntries} max_depth=${limits.maxDepth} ` +
      `request_timeout_ms=${limits.requestTimeoutMs} max_search_files=${limits.maxSearchFiles}`,
    audit.path === undefined ? 'audit: stderr' : `audit: file ${audit.path} (rotate at ${audit.maxBytes} bytes)`,
    `deny: ${DEFAULT_DENY_PATTERNS.length} default patterns${extra.length > 0 ? `, extra: ${extra.join(', ')}` : ''}`,
    `content scan: ${config.contentScan ? 'on' : 'off'}`,
    git === undefined ? 'git: off' : `git: read-only (git ${git.version} at ${git.path})`,
  ];
}

/** Operator-facing summary of HTTP/OAuth settings for `--http --check`. */
export function describeHttpConfig(http: HttpConfig): string[] {
  const { oauth } = http;
  const hostDisplay = http.host.includes(':') && !http.host.startsWith('[') ? `[${http.host}]` : http.host;
  return [
    `http: listen http://${hostDisplay}:${http.port}${http.mcpPath} (public ${http.publicUrl.href}, rate limit ${http.rateLimitPerMin}/min)`,
    `http origins: ${http.allowedOrigins.join(', ')}`,
    `oauth: issuer=${oauth.issuer} audience=${oauth.audience} jwks=${oauth.jwksUri ?? 'discovery'} token=${oauth.tokenSource}`,
    `oauth subjects: ${oauth.allowedSubjects.join(', ')}`,
    `oauth scopes: ${oauth.requiredScopes.length > 0 ? oauth.requiredScopes.join(', ') : '(none)'}`,
    `oauth algorithms: ${oauth.algorithms.join(', ')}`,
  ];
}
