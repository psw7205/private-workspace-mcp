#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { assertAuditLogWritable, createAuditSink } from './audit/audit-log.js';
import { describeConfig, describeHttpConfig, parseCli, SERVER_LABEL, USAGE } from './cli.js';
import { loadConfig } from './config/config.js';
import { detectGit, GitRunner, type GitInstallation } from './git/runner.js';
import { resolveJwksUri } from './http/auth.js';
import { isLoopbackHost, loadHttpConfig, type HttpConfig } from './http/config.js';
import { startHttpServer, type HttpServerHandle } from './http/server.js';
import { createServerFactory, SERVER_NAME, SERVER_VERSION } from './server/server.js';

// While serving, stdout is the MCP protocol channel (stdio) and every diagnostic goes to stderr.
// Only `--version`, which never serves, writes to stdout.
async function main(): Promise<void> {
  const command = parseCli(process.argv.slice(2));
  if (command === undefined) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (command === 'version') {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  const isHttp = command === 'serve-http' || command === 'check-http';
  const isCheck = command === 'check' || command === 'check-http';

  let config;
  let httpConfig: HttpConfig | undefined;
  let git: GitInstallation | undefined;
  try {
    config = await loadConfig(process.env);
    if (isHttp) httpConfig = loadHttpConfig(process.env);
    // Fail closed when Git was asked for but is missing or too old (ADR-004 §2.9).
    if (config.git) git = await detectGit(config.workspaces.map(({ root }) => root));
    // Serving falls back to stderr when the audit file cannot be written; --check reports it instead (M79).
    if (isCheck && config.audit.path !== undefined) await assertAuditLogWritable(config.audit.path);
  } catch (error) {
    console.error(`${SERVER_NAME}: invalid configuration: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }

  if (isCheck) {
    // No transport, no audit sink, no network calls, no stdin/signal handlers: the process exits once stderr drains.
    const lines = [...describeConfig(config, git), ...(httpConfig ? describeHttpConfig(httpConfig) : [])];
    if (httpConfig && !isLoopbackHost(httpConfig.host)) {
      lines.push(`warning: MCP_HTTP_HOST="${httpConfig.host}" binds a non-loopback address; put TLS termination in front`);
    }
    console.error(lines.join('\n'));
    return;
  }

  const runner = git && new GitRunner({ gitPath: git.path, roots: config.workspaces.map(({ root }) => root) });
  const audit = createAuditSink(config.audit);
  const described = config.multi
    ? `workspaces ${config.workspaces.map(({ name, mode }) => `"${name}" ${mode}`).join(', ')}`
    : config.workspaces.map(({ name, mode }) => `workspace "${name}", ${mode}`).join('');

  if (isHttp && httpConfig) {
    let jwksUrl: URL;
    try {
      jwksUrl = await resolveJwksUri(httpConfig.oauth);
    } catch (error) {
      console.error(`${SERVER_NAME}: OAuth startup failed: ${(error as Error).message}`);
      process.exitCode = 1;
      return;
    }

    let httpHandle: HttpServerHandle;
    try {
      httpHandle = await startHttpServer({ config, http: httpConfig, jwksUrl, audit, git: runner });
    } catch (error) {
      console.error(`${SERVER_NAME}: failed to start HTTP server: ${(error as Error).message}`);
      process.exitCode = 1;
      return;
    }

    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      runner?.killAll();
      setTimeout(() => process.exit(0), 3000).unref();
      void httpHandle.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('exit', () => runner?.killAll());

    if (!isLoopbackHost(httpConfig.host)) {
      console.error(`${SERVER_NAME}: warning: binding non-loopback address ${httpConfig.host}; keep TLS termination in front`);
    }
    console.error(`${SERVER_LABEL} listening on ${httpHandle.url} (${described}${git ? ', git read-only' : ''})`);
    return;
  }

  const handle = serveStdio(createServerFactory(config, audit, runner), {
    onerror: (error) => console.error(`${SERVER_NAME}: transport error: ${error.message}`),
  });

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    // git children run in their own process groups, so they do not die with this process (ADR-004 §2.7).
    runner?.killAll();
    // Do not let an in-flight call keep the child alive after its parent is gone.
    setTimeout(() => process.exit(0), 3000).unref();
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The parent (tunnel-client) closing our stdin means the connection is over.
  process.stdin.on('end', shutdown);
  process.on('exit', () => runner?.killAll());

  console.error(`${SERVER_LABEL} listening on stdio (${described}${git ? ', git read-only' : ''})`);
}

void main();
