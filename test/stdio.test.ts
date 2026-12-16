import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, type ClientOptions } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { serverBuild } from '../scripts/bundle.js';
import { createFixture, expectNoHostPath, FAKE_CREDENTIALS, initRepository, type Fixture } from './helpers.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// TEST_SERVER_ENTRY runs this suite against a `pnpm bundle` output (release/index.mjs) instead of the source.
const serverArgs = process.env.TEST_SERVER_ENTRY
  ? [path.resolve(projectRoot, process.env.TEST_SERVER_ENTRY)]
  : ['--import', 'tsx', path.join(projectRoot, 'src/index.ts')];
// Only a bundle knows the commit it was built from (M84).
const expectedBuild = process.env.TEST_SERVER_ENTRY ? serverBuild() : 'unknown';

type ToolText = { content: Array<{ type: string; text?: string }>; isError?: boolean };

function parseText(result: unknown): any {
  const text = (result as ToolText).content[0]?.text;
  if (text === undefined) throw new Error('tool result has no text content');
  return JSON.parse(text);
}

async function connect(env: Record<string, string>, versionNegotiation?: ClientOptions['versionNegotiation']) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: serverArgs,
    cwd: projectRoot,
    env: { ...getDefaultEnvironment(), ...env },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const client = new Client(
    { name: 'pwmcp-test', version: '0.0.0' },
    versionNegotiation ? { versionNegotiation } : undefined,
  );
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

/** Runs the entry with CLI arguments to completion; stdin stays open so a serve-mode regression times out. */
async function runCli(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [...serverArgs, ...args], {
    cwd: projectRoot,
    env: { ...getDefaultEnvironment(), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  // 'close', not 'exit': stdio may still hold unread output when 'exit' fires.
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

const stopCases: Array<[string, (child: ChildProcess) => void]> = [
  ['stdin closes', (child) => void child.stdin?.end()],
];
// Windows has no POSIX signals: kill() terminates the process without running handlers.
if (process.platform !== 'win32') stopCases.push(['SIGTERM arrives', (child) => void child.kill('SIGTERM')]);

describe('stdio server', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await createFixture();
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  describe('read-write mode over a 2025-era (legacy initialize) connection', () => {
    let session: Awaited<ReturnType<typeof connect>>;

    beforeAll(async () => {
      session = await connect({ WORKSPACE_ROOT: fixture.root, WORKSPACE_MODE: 'read-write', WORKSPACE_MAX_DEPTH: '2' });
      expect(session.client.getProtocolEra()).toBe('legacy');
    });

    afterAll(async () => {
      await session.client.close();
    });

    it('reports the package.json version', async () => {
      // SERVER_VERSION is a hand-kept copy; releases are tagged from package.json.
      const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string };
      expect(session.client.getServerVersion()).toMatchObject({ name: 'private-workspace-mcp', version: pkg.version });
    });

    it('advertises exactly the workspace tools with behavior hints', async () => {
      const { tools } = await session.client.listTools();
      const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
      expect(Object.keys(byName).sort()).toEqual([
        'edit_file',
        'find_files',
        'get_workspace_info',
        'list_directory',
        'multi_edit_file',
        'read_file',
        'search_text',
        'write_file',
      ]);
      expect(byName.read_file?.annotations?.readOnlyHint).toBe(true);
      expect(byName.list_directory?.annotations?.readOnlyHint).toBe(true);
      expect(byName.find_files?.annotations?.readOnlyHint).toBe(true);
      expect(byName.search_text?.annotations?.readOnlyHint).toBe(true);
      expect(byName.write_file?.annotations?.destructiveHint).toBe(true);
      expect(byName.edit_file?.annotations?.destructiveHint).toBe(true);
      expect(byName.multi_edit_file?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(byName.multi_edit_file?.inputSchema.properties?.edits).toMatchObject({ type: 'array', minItems: 1, maxItems: 100 });
      // v0.1.0 edit_file input stays as released, plus the optional dry_run (M49).
      expect(Object.keys(byName.edit_file?.inputSchema.properties ?? {}).sort()).toEqual([
        'dry_run',
        'expected_revision',
        'new_string',
        'old_string',
        'path',
        'replace_all',
      ]);
      for (const name of ['write_file', 'edit_file', 'multi_edit_file']) {
        expect(byName[name]?.inputSchema.properties?.dry_run, name).toMatchObject({ type: 'boolean', default: false });
        expect(byName[name]?.inputSchema.required ?? [], name).not.toContain('dry_run');
        expect(byName[name]?.outputSchema?.required, name).toEqual(expect.arrayContaining(['bytes_written', 'revision']));
      }
      for (const tool of tools) expect(tool.inputSchema.properties ?? {}).not.toHaveProperty('workspace');
      for (const name of ['write_file', 'edit_file', 'multi_edit_file']) {
        expect(byName[name]?.description, name).toMatch(/Fails with READ_ONLY unless the operator enabled read-write mode\.$/);
      }
    });

    it('previews edits with dry_run without writing and audits the flag', async () => {
      const read = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'src/index.ts' } }));
      const preview = await session.client.callTool({
        name: 'edit_file',
        arguments: { path: 'src/index.ts', old_string: 'export', new_string: 'import', expected_revision: read.revision, dry_run: true },
      });
      expect(preview.structuredContent).toEqual({
        path: 'src/index.ts',
        dry_run: true,
        replacements: 1,
        bytes_written: 0,
        revision: expect.stringMatching(/^sha256:/),
        diff: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export {};\n+import {};\n',
        diff_truncated: false,
      });
      expectNoHostPath(JSON.stringify(preview), fixture);

      const multiPreview = parseText(
        await session.client.callTool({
          name: 'multi_edit_file',
          arguments: {
            path: 'src/index.ts',
            expected_revision: read.revision,
            dry_run: true,
            edits: [
              { old_string: 'export', new_string: 'import' },
              { old_string: '{}', new_string: '{ x }' },
            ],
          },
        }),
      );
      expect(multiPreview).toMatchObject({ dry_run: true, replacements: 2, edit_replacements: [1, 1], bytes_written: 0 });
      expect(multiPreview.diff).toContain('+import { x };\n');

      const failed = await session.client.callTool({
        name: 'edit_file',
        arguments: { path: 'src/index.ts', old_string: 'missing', new_string: 'x', expected_revision: read.revision, dry_run: true },
      });
      expect(parseText(failed).error.code).toBe('EDIT_NO_MATCH');

      const writePreview = await session.client.callTool({
        name: 'write_file',
        arguments: { path: 'src/index.ts', content: 'import {};\n', expected_revision: read.revision, dry_run: true },
      });
      expect(writePreview.structuredContent).toEqual({
        path: 'src/index.ts',
        dry_run: true,
        created: false,
        bytes_written: 0,
        revision: (preview.structuredContent as { revision: string }).revision,
        diff: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export {};\n+import {};\n',
        diff_truncated: false,
      });

      const after = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'src/index.ts' } }));
      expect(after).toMatchObject({ content: 'export {};\n', revision: read.revision });

      // Without dry_run the output keeps the v0.1.0 shape.
      const applied = await session.client.callTool({
        name: 'edit_file',
        arguments: { path: 'src/index.ts', old_string: 'export', new_string: 'import', expected_revision: read.revision },
      });
      expect(Object.keys(applied.structuredContent ?? {}).sort()).toEqual(['bytes_written', 'path', 'replacements', 'revision']);
      expect((applied.structuredContent as { revision: string }).revision).toBe((preview.structuredContent as { revision: string }).revision);
      await session.client.callTool({
        name: 'write_file',
        arguments: { path: 'src/index.ts', content: 'export {};\n', expected_revision: (applied.structuredContent as { revision: string }).revision },
      });

      const records = session
        .stderr()
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .filter((record) => record.path === 'src/index.ts' && record.tool !== 'read_file');
      expect(records.map((record) => [record.tool, record.ok, record.dry_run, record.bytes_written])).toEqual([
        ['edit_file', true, true, undefined],
        ['multi_edit_file', true, true, undefined],
        ['edit_file', false, true, undefined],
        ['write_file', true, true, undefined],
        ['edit_file', true, undefined, 11],
        ['write_file', true, undefined, 11],
      ]);
      expect(session.stderr()).not.toContain('import {}');
    });

    it('describes the workspace without exposing the host path', async () => {
      const result = await session.client.callTool({ name: 'get_workspace_info', arguments: {} });
      const info = parseText(result);
      expect(info).toMatchObject({
        name: 'workspace',
        root: '.',
        mode: 'read-write',
        platform: process.platform,
        limits: { max_read_bytes: 1_048_576, max_depth: 2 },
      });
      expect(Object.keys(info)).toEqual(['name', 'root', 'mode', 'platform', 'limits', 'git', 'server_version', 'server_build']);
      expect(info.git).toBe(false);
      const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string };
      expect(info.server_version).toBe(pkg.version);
      expect(info.server_build).toBe(expectedBuild);
      expectNoHostPath(JSON.stringify(result), fixture);
    });

    it('lists, reads, and writes with revision checks', async () => {
      const listing = parseText(await session.client.callTool({ name: 'list_directory', arguments: { path: '.' } }));
      expect(listing.entries.map((entry: { path: string }) => entry.path)).toContain('README.md');

      const read = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'README.md' } }));
      expect(read.content).toBe('# readme\n');

      const written = parseText(
        await session.client.callTool({
          name: 'write_file',
          arguments: { path: 'README.md', content: '# v2\n', expected_revision: read.revision },
        }),
      );
      expect(written.created).toBe(false);

      const stale = await session.client.callTool({
        name: 'write_file',
        arguments: { path: 'README.md', content: '# v3\n', expected_revision: read.revision },
      });
      expect((stale as ToolText).isError).toBe(true);
      expect(parseText(stale).error.code).toBe('REVISION_CONFLICT');

      const edited = parseText(
        await session.client.callTool({
          name: 'edit_file',
          arguments: { path: 'README.md', old_string: 'v2', new_string: 'v3', expected_revision: written.revision },
        }),
      );
      expect(edited).toMatchObject({ path: 'README.md', replacements: 1 });
      const reread = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'README.md' } }));
      expect(reread).toMatchObject({ content: '# v3\n', revision: edited.revision });

      const failed = await session.client.callTool({
        name: 'multi_edit_file',
        arguments: {
          path: 'README.md',
          expected_revision: edited.revision,
          edits: [
            { old_string: 'v3', new_string: 'v4' },
            { old_string: 'missing', new_string: 'x' },
          ],
        },
      });
      expect((failed as ToolText).isError).toBe(true);
      expect(parseText(failed).error.code).toBe('EDIT_NO_MATCH');
      expect(parseText(failed).error.message).toContain('edits[1]');
      expectNoHostPath(JSON.stringify(failed), fixture);

      const multi = parseText(
        await session.client.callTool({
          name: 'multi_edit_file',
          arguments: {
            path: 'README.md',
            expected_revision: edited.revision,
            edits: [
              { old_string: 'v3', new_string: 'v4' },
              { old_string: '# v4', new_string: '## v4' },
            ],
          },
        }),
      );
      expect(multi).toMatchObject({ path: 'README.md', replacements: 2, edit_replacements: [1, 1] });
      const final = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'README.md' } }));
      expect(final).toMatchObject({ content: '## v4\n', revision: multi.revision });
    });

    it('returns classified errors for escapes and denied files without host paths', async () => {
      for (const [args, code] of [
        [{ path: '../outside/private.txt' }, 'PATH_OUTSIDE_WORKSPACE'],
        [{ path: 'link-outside-file' }, 'PATH_OUTSIDE_WORKSPACE'],
        [{ path: '.env' }, 'PATH_BLOCKED'],
      ] as const) {
        const result = await session.client.callTool({ name: 'read_file', arguments: args });
        expect((result as ToolText).isError).toBe(true);
        expect(parseText(result).error.code).toBe(code);
        expectNoHostPath(JSON.stringify(result), fixture);
      }
    });

    it('finds files by glob without denied entries', async () => {
      const found = parseText(await session.client.callTool({ name: 'find_files', arguments: { pattern: '**/*' } }));
      const paths = found.files.map((file: { path: string }) => file.path);
      expect(paths).toContain('src/index.ts');
      expect(paths).not.toContain('.env');
      expectNoHostPath(JSON.stringify(found), fixture);
    });

    it('searches text without denied files or content in the audit log', async () => {
      const found = parseText(await session.client.callTool({ name: 'search_text', arguments: { query: 'export' } }));
      expect(found.matches).toContainEqual({ path: 'src/index.ts', line: 1, column: 1, text: 'export {};' });
      expect(found).not.toHaveProperty('bytesRead');
      const secret = parseText(await session.client.callTool({ name: 'search_text', arguments: { query: 'SECRET' } }));
      expect(secret.matches).toEqual([]);
      expectNoHostPath(JSON.stringify(found), fixture);
      const audit = session
        .stderr()
        .split('\n')
        .filter((line) => line.includes('"search_text"'));
      expect(audit.at(-1)).not.toContain('SECRET');
      expect(JSON.parse(audit[0] ?? '{}')).toMatchObject({ tool: 'search_text', ok: true });
      expect(JSON.parse(audit[0] ?? '{}').bytes_read).toBeGreaterThan(0);

      const multiline = await session.client.callTool({ name: 'search_text', arguments: { query: 'a\nb' } });
      expect((multiline as ToolText).isError).toBe(true);
    });

    it('searches with an opt-in RE2 regex and rejects invalid patterns', async () => {
      const { tools } = await session.client.listTools();
      const schema = tools.find((tool) => tool.name === 'search_text')?.inputSchema;
      expect(schema?.properties?.regex).toMatchObject({ type: 'boolean', default: false });
      expect(schema?.required ?? []).not.toContain('regex');

      const found = parseText(await session.client.callTool({ name: 'search_text', arguments: { query: '^exp\\w+ \\{\\};$', regex: true } }));
      expect(found.matches).toContainEqual({ path: 'src/index.ts', line: 1, column: 1, text: 'export {};' });
      const literal = parseText(await session.client.callTool({ name: 'search_text', arguments: { query: '^exp\\w+' } }));
      expect(literal.matches).toEqual([]);

      const invalid = await session.client.callTool({ name: 'search_text', arguments: { query: '(a', regex: true } });
      expect((invalid as ToolText).isError).toBe(true);
      expect(parseText(invalid).error.code).toBe('INVALID_PATH');
      expectNoHostPath(JSON.stringify(invalid), fixture);
    });

    it('rejects a depth above the configured maximum before running', async () => {
      const result = await session.client.callTool({ name: 'list_directory', arguments: { path: '.', depth: 3 } });
      expect((result as ToolText).isError).toBe(true);
    });

    it('writes one JSON audit line per call to stderr, without file content', async () => {
      await session.client.callTool({ name: 'read_file', arguments: { path: 'src/index.ts' } });
      const records = session
        .stderr()
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line));
      const readAudit = records.find((record) => record.tool === 'read_file' && record.path === 'src/index.ts');
      expect(readAudit).toMatchObject({ event: 'tool_call', ok: true, bytes_read: 11 });
      expect(readAudit.request_id).toBeDefined();
      expect(session.stderr()).not.toContain('export {};');
    });
  });

  describe('multiple workspaces (WORKSPACE_ROOTS)', () => {
    let other: Fixture;
    let session: Awaited<ReturnType<typeof connect>>;
    const pathTools = ['edit_file', 'find_files', 'list_directory', 'multi_edit_file', 'read_file', 'search_text', 'write_file'];

    beforeAll(async () => {
      other = await createFixture();
      session = await connect({
        WORKSPACE_ROOTS: `api=${fixture.root},web=${other.root}`,
        WORKSPACE_MODE: 'read-write',
      });
    });

    afterAll(async () => {
      await session.client.close();
      await other.cleanup();
    });

    const call = (name: string, args: Record<string, unknown>) => session.client.callTool({ name, arguments: args });

    it('requires a workspace argument limited to the configured names', async () => {
      const { tools } = await session.client.listTools();
      for (const tool of tools) {
        if (!pathTools.includes(tool.name)) continue;
        expect(tool.inputSchema.required, tool.name).toContain('workspace');
        expect(tool.inputSchema.properties?.workspace, tool.name).toMatchObject({ enum: ['api', 'web'] });
      }
      const info = tools.find((tool) => tool.name === 'get_workspace_info');
      expect(info?.inputSchema.properties ?? {}).not.toHaveProperty('workspace');
      for (const name of ['write_file', 'edit_file', 'multi_edit_file']) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.description, name).toMatch(/Writable workspaces: api, web\.$/);
      }
    });

    it('lists the workspaces without host paths', async () => {
      const result = await call('get_workspace_info', {});
      const info = parseText(result);
      expect(info.workspaces).toEqual([
        { name: 'api', mode: 'read-write' },
        { name: 'web', mode: 'read-write' },
      ]);
      expect(info).not.toHaveProperty('root');
      expect(info).not.toHaveProperty('mode');
      expect(info.server_version).toEqual(expect.any(String));
      expect(info.server_build).toBe(expectedBuild);
      expectNoHostPath(JSON.stringify(result), fixture);
      expectNoHostPath(JSON.stringify(result), other);
    });

    it('keeps each call inside the selected workspace', async () => {
      const created = parseText(await call('write_file', { workspace: 'web', path: 'only-web.txt', content: 'web\n' }));
      expect(created.created).toBe(true);
      expect(parseText(await call('read_file', { workspace: 'web', path: 'only-web.txt' })).content).toBe('web\n');

      const missing = await call('read_file', { workspace: 'api', path: 'only-web.txt' });
      expect(parseText(missing).error.code).toBe('FILE_NOT_FOUND');
      const found = parseText(await call('find_files', { workspace: 'api', pattern: '**/only-web.txt' }));
      expect(found.files).toEqual([]);
      const searched = parseText(await call('search_text', { workspace: 'api', query: 'web' }));
      expect(searched.matches).toEqual([]);
    });

    it('applies escape and deny checks per workspace without host paths', async () => {
      for (const workspace of ['api', 'web']) {
        for (const [args, code] of [
          [{ path: '../outside/private.txt' }, 'PATH_OUTSIDE_WORKSPACE'],
          [{ path: 'link-outside-file' }, 'PATH_OUTSIDE_WORKSPACE'],
          [{ path: '.env' }, 'PATH_BLOCKED'],
        ] as const) {
          const result = await call('read_file', { workspace, ...args });
          expect(parseText(result).error.code).toBe(code);
          expectNoHostPath(JSON.stringify(result), fixture);
          expectNoHostPath(JSON.stringify(result), other);
        }
      }
    });

    it.each([
      ['a missing workspace', { path: 'README.md' }],
      ['an unknown workspace', { workspace: 'nope', path: 'README.md' }],
    ])('rejects %s', async (_label, args) => {
      const result = await call('read_file', args);
      expect((result as ToolText).isError).toBe(true);
      expectNoHostPath(JSON.stringify(result), fixture);
      expectNoHostPath(JSON.stringify(result), other);
    });

    it('records the workspace in the audit log', async () => {
      await call('read_file', { workspace: 'api', path: 'src/index.ts' });
      const records = session
        .stderr()
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line));
      expect(records.find((record) => record.tool === 'read_file' && record.path === 'src/index.ts')).toMatchObject({
        workspace: 'api',
        ok: true,
      });
      expect(records.find((record) => record.tool === 'get_workspace_info')).not.toHaveProperty('workspace');
    });
  });

  describe('per-workspace mode (WORKSPACE_READ_WRITE)', () => {
    let other: Fixture;
    let session: Awaited<ReturnType<typeof connect>>;

    beforeAll(async () => {
      other = await createFixture();
      session = await connect({ WORKSPACE_ROOTS: `api=${fixture.root},web=${other.root}`, WORKSPACE_READ_WRITE: 'web' });
    });

    afterAll(async () => {
      await session.client.close();
      await other.cleanup();
    });

    const call = (name: string, args: Record<string, unknown>) => session.client.callTool({ name, arguments: args });
    const expectNoHostPaths = (result: unknown) => {
      expectNoHostPath(JSON.stringify(result), fixture);
      expectNoHostPath(JSON.stringify(result), other);
    };

    it('reports each workspace mode without a shared one', async () => {
      const result = await call('get_workspace_info', {});
      const info = parseText(result);
      expect(info.workspaces).toEqual([
        { name: 'api', mode: 'read-only' },
        { name: 'web', mode: 'read-write' },
      ]);
      expect(info).not.toHaveProperty('mode');
      expectNoHostPaths(result);
    });

    it('names the writable workspaces in the write tool descriptions', async () => {
      const { tools } = await session.client.listTools();
      for (const name of ['write_file', 'edit_file', 'multi_edit_file']) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.description, name).toContain('Writable workspaces: web.');
        expect(tool?.annotations?.destructiveHint, name).toBe(true);
      }
    });

    it('rejects writes to a read-only workspace and allows the writable one', async () => {
      const denied = await call('write_file', { workspace: 'api', path: 'new.txt', content: 'x' });
      expect(parseText(denied).error.code).toBe('READ_ONLY');
      expectNoHostPaths(denied);

      const read = parseText(await call('read_file', { workspace: 'api', path: 'README.md' }));
      const edit = await call('edit_file', {
        workspace: 'api',
        path: 'README.md',
        old_string: read.content.slice(0, 1),
        new_string: 'x',
        expected_revision: read.revision,
      });
      expect(parseText(edit).error.code).toBe('READ_ONLY');
      expectNoHostPaths(edit);

      const created = parseText(await call('write_file', { workspace: 'web', path: 'new.txt', content: 'web\n' }));
      expect(created.created).toBe(true);
      const edited = parseText(
        await call('edit_file', {
          workspace: 'web',
          path: 'new.txt',
          old_string: 'web',
          new_string: 'web2',
          expected_revision: created.revision,
        }),
      );
      expect(edited.replacements).toBe(1);
      expect(parseText(await call('read_file', { workspace: 'api', path: 'new.txt' })).error.code).toBe('FILE_NOT_FOUND');

      const multiDenied = await call('multi_edit_file', {
        workspace: 'api',
        path: 'README.md',
        edits: [{ old_string: read.content.slice(0, 1), new_string: 'x' }],
        expected_revision: read.revision,
      });
      expect(parseText(multiDenied).error.code).toBe('READ_ONLY');
      expectNoHostPaths(multiDenied);
      expect(parseText(await call('read_file', { workspace: 'api', path: 'README.md' })).revision).toBe(read.revision);

      const multi = parseText(
        await call('multi_edit_file', {
          workspace: 'web',
          path: 'new.txt',
          edits: [
            { old_string: 'web2', new_string: 'web3' },
            { old_string: 'web3', new_string: 'web4' },
          ],
          expected_revision: edited.revision,
        }),
      );
      expect(multi).toMatchObject({ replacements: 2, edit_replacements: [1, 1] });
      expect(parseText(await call('read_file', { workspace: 'web', path: 'new.txt' })).content).toBe('web4\n');
    });

    it('records the read-only workspace in the audit log', async () => {
      await call('write_file', { workspace: 'api', path: 'audit.txt', content: 'x' });
      const records = session
        .stderr()
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line));
      expect(records.find((record) => record.tool === 'write_file' && record.path === 'audit.txt')).toMatchObject({
        workspace: 'api',
        ok: false,
        error_code: 'READ_ONLY',
      });
    });
  });

  describe('read-only Git tools (WORKSPACE_GIT=read-only, ADR-004)', () => {
    let repo: Fixture;
    let plain: Fixture;
    const gitTools = ['git_diff', 'git_log', 'git_show', 'git_status'];

    beforeAll(async () => {
      repo = await createFixture();
      plain = await createFixture();
      await initRepository(repo);
    });

    afterAll(async () => {
      await repo.cleanup();
      await plain.cleanup();
    });

    const expectNoHostPaths = (result: unknown) => {
      for (const target of [repo, plain]) expectNoHostPath(JSON.stringify(result), target);
    };

    it('declares every behavior hint explicitly, with destructiveHint false on read tools', async () => {
      // MCP defaults destructiveHint to true when omitted, so read tools must say false.
      const readTools = ['get_workspace_info', 'list_directory', 'read_file', 'find_files', 'search_text', ...gitTools];
      const session = await connect({ WORKSPACE_ROOT: repo.root, WORKSPACE_GIT: 'read-only' });
      try {
        const { tools } = await session.client.listTools();
        expect(tools).toHaveLength(12);
        for (const tool of tools) {
          for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
            expect(typeof tool.annotations?.[hint], `${tool.name}.${hint}`).toBe('boolean');
          }
        }
        for (const name of readTools) {
          const tool = tools.find((candidate) => candidate.name === name);
          expect(tool?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
        }
      } finally {
        await session.client.close();
      }
    });

    it('registers the four tools with read-only hints and reports git in get_workspace_info', async () => {
      const session = await connect({ WORKSPACE_ROOT: repo.root, WORKSPACE_GIT: 'read-only' }, { mode: { pin: '2026-07-28' } });
      try {
        const { tools } = await session.client.listTools();
        expect(tools).toHaveLength(12);
        for (const name of gitTools) {
          const tool = tools.find((candidate) => candidate.name === name);
          expect(tool?.annotations, name).toMatchObject({ readOnlyHint: true, openWorldHint: false });
          expect(tool?.inputSchema.properties ?? {}, name).not.toHaveProperty('workspace');
        }
        const info = parseText(await session.client.callTool({ name: 'get_workspace_info', arguments: {} }));
        expect(info.git).toBe(true);

        const status = parseText(await session.client.callTool({ name: 'git_status', arguments: {} }));
        expect(status).toMatchObject({ branch: 'main', upstream: null, entries: [], truncated: false });
        const log = parseText(await session.client.callTool({ name: 'git_log', arguments: {} }));
        expect(log.commits.map((commit: { message: string }) => commit.message)).toEqual(['initial']);
        const show = await session.client.callTool({ name: 'git_show', arguments: { rev: 'HEAD' } });
        const shown = parseText(show);
        const shownPaths = shown.files.map((file: { path: string }) => file.path);
        expect(shownPaths).toContain('README.md');
        expect(shownPaths).not.toContain('.env');
        expect(shown.patch).not.toContain('a/.env');
        expect(JSON.stringify(shown)).not.toContain('SECRET=1');
        // The fixture's absolute symlinks are committed, so their targets are blob content in the
        // patch, like read_file content; only messages must be free of host paths (M63).
        expect(shown.patch).toContain('+.env\n\\ No newline at end of file');

        const invalid = await session.client.callTool({ name: 'git_show', arguments: { rev: 'HEAD:.env' } });
        expect(parseText(invalid).error.code).toBe('INVALID_REVISION');
        const blocked = await session.client.callTool({ name: 'git_log', arguments: { path: '.env' } });
        expect(parseText(blocked).error.code).toBe('PATH_BLOCKED');
        expectNoHostPaths(invalid);

        const records = session
          .stderr()
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line));
        expect(records.find((record) => record.tool === 'git_log' && record.ok)).toMatchObject({ bytes_read: expect.any(Number) });
        expect(records.find((record) => record.tool === 'git_show' && !record.ok)).toMatchObject({ error_code: 'INVALID_REVISION' });
        expect(session.stderr()).not.toContain('HEAD:.env');
        expect(session.stderr()).not.toContain('SECRET=1');
      } finally {
        await session.client.close();
      }
    });

    it('selects the repository per workspace and rejects a workspace that is not one', async () => {
      const session = await connect({ WORKSPACE_ROOTS: `api=${repo.root},web=${plain.root}`, WORKSPACE_GIT: 'read-only' });
      try {
        const { tools } = await session.client.listTools();
        for (const name of gitTools) {
          const tool = tools.find((candidate) => candidate.name === name);
          expect(tool?.inputSchema.required, name).toContain('workspace');
        }
        const ok = parseText(await session.client.callTool({ name: 'git_status', arguments: { workspace: 'api' } }));
        expect(ok.branch).toBe('main');
        const rejected = await session.client.callTool({ name: 'git_status', arguments: { workspace: 'web' } });
        expect(parseText(rejected).error.code).toBe('NOT_A_REPOSITORY');
        expectNoHostPaths(rejected);
      } finally {
        await session.client.close();
      }
    });

    it('--check reports git with its version, and git off by default', async () => {
      const on = await runCli(['--check'], { WORKSPACE_ROOT: repo.root, WORKSPACE_GIT: 'read-only' });
      expect(on).toMatchObject({ code: 0, stdout: '' });
      expect(on.stderr).toMatch(/^git: read-only \(git \d+\.\d+\S* at .+\)$/m);
      const off = await runCli(['--check'], { WORKSPACE_ROOT: repo.root });
      expect(off.stderr).toMatch(/^git: off$/m);
    });

    it('fails closed at startup when git is unavailable', async () => {
      const env = { WORKSPACE_ROOT: repo.root, WORKSPACE_GIT: 'read-only', PATH: plain.outside };
      const checked = await runCli(['--check'], env);
      const started = await runCli([], env);
      expect(checked).toMatchObject({ code: 1, stdout: '' });
      expect(started).toMatchObject({ code: 1, stdout: '' });
      expect(started.stderr).toBe(checked.stderr);
      expect(checked.stderr).toContain('invalid configuration: WORKSPACE_GIT=read-only requires git on PATH');
    });
  });

  it('serves a 2026-07-28 (stateless) connection', async () => {
    const session = await connect({ WORKSPACE_ROOT: fixture.root }, { mode: { pin: '2026-07-28' } });
    try {
      expect(session.client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
      const { tools } = await session.client.listTools();
      expect(tools).toHaveLength(8);
      const read = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'src/index.ts' } }));
      expect(read.content).toBe('export {};\n');
    } finally {
      await session.client.close();
    }
  });

  it('writes audit records to WORKSPACE_AUDIT_LOG instead of stderr', async () => {
    const auditLog = path.join(fixture.outside, 'audit.jsonl');
    const session = await connect({ WORKSPACE_ROOT: fixture.root, WORKSPACE_AUDIT_LOG: auditLog });
    try {
      await session.client.callTool({ name: 'read_file', arguments: { path: 'src/index.ts' } });
      const records = (await readFile(auditLog, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
      expect(records.at(-1)).toMatchObject({ tool: 'read_file', path: 'src/index.ts', ok: true });
      expect(session.stderr()).not.toContain('"event":"tool_call"');
    } finally {
      await session.client.close();
      await rm(auditLog, { force: true });
    }
  });

  it('applies WORKSPACE_EXTRA_DENY_PATTERNS on top of the defaults', async () => {
    const session = await connect({ WORKSPACE_ROOT: fixture.root, WORKSPACE_EXTRA_DENY_PATTERNS: 'README*' });
    try {
      const readme = await session.client.callTool({ name: 'read_file', arguments: { path: 'README.md' } });
      expect(parseText(readme).error.code).toBe('PATH_BLOCKED');
      const env = await session.client.callTool({ name: 'read_file', arguments: { path: '.env' } });
      expect(parseText(env).error.code).toBe('PATH_BLOCKED');
    } finally {
      await session.client.close();
    }
  });

  describe('content scan (ADR-010)', () => {
    let scanned: Fixture;
    const key = FAKE_CREDENTIALS.github;

    beforeAll(async () => {
      scanned = await createFixture();
      await writeFile(path.join(scanned.root, 'backup.json'), `{"API_KEY": "${key}"}\n`);
    });

    afterAll(async () => {
      await scanned.cleanup();
    });

    it('blocks a file with credential content and audits only the pattern id', async () => {
      const session = await connect({ WORKSPACE_ROOT: scanned.root });
      try {
        const read = await session.client.callTool({ name: 'read_file', arguments: { path: 'backup.json' } });
        expect(parseText(read)).toEqual({
          error: { code: 'PATH_BLOCKED', message: 'backup.json is blocked by the sensitive file policy' },
        });
        const search = parseText(await session.client.callTool({ name: 'search_text', arguments: { query: 'API_KEY' } }));
        expect(search.matches).toEqual([]);
        const listed = parseText(await session.client.callTool({ name: 'list_directory', arguments: { path: '.' } }));
        expect(listed.entries.map((entry: { path: string }) => entry.path)).toContain('backup.json');

        const records = session
          .stderr()
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line));
        expect(records.find((record) => record.tool === 'read_file')).toMatchObject({
          ok: false,
          error_code: 'PATH_BLOCKED',
          error_detail: 'content:github',
        });
        expect(records.find((record) => record.tool === 'search_text')).toMatchObject({ ok: true, content_blocked: 1 });
        expect(records.find((record) => record.tool === 'list_directory')).not.toHaveProperty('content_blocked');
        expect(session.stderr()).not.toContain(key);
        expectNoHostPath(JSON.stringify(read), scanned);
      } finally {
        await session.client.close();
      }
    });

    it('reads the file with WORKSPACE_CONTENT_SCAN=off', async () => {
      const session = await connect({ WORKSPACE_ROOT: scanned.root, WORKSPACE_CONTENT_SCAN: 'off' });
      try {
        const read = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'backup.json' } }));
        expect(read.content).toContain(key);
      } finally {
        await session.client.close();
      }
    });

    it('--check reports the scan, and startup rejects other values', async () => {
      expect((await runCli(['--check'], { WORKSPACE_ROOT: scanned.root })).stderr).toMatch(/^content scan: on$/m);
      const off = await runCli(['--check'], { WORKSPACE_ROOT: scanned.root, WORKSPACE_CONTENT_SCAN: 'off' });
      expect(off.stderr).toMatch(/^content scan: off$/m);
      const invalid = await runCli([], { WORKSPACE_ROOT: scanned.root, WORKSPACE_CONTENT_SCAN: 'false' });
      expect(invalid).toMatchObject({ code: 1, stdout: '' });
      expect(invalid.stderr).toBe('private-workspace-mcp: invalid configuration: WORKSPACE_CONTENT_SCAN must be "on" or "off"\n');
    });
  });

  it('is read-only unless read-write is configured', async () => {
    const session = await connect({ WORKSPACE_ROOT: fixture.root });
    try {
      const result = await session.client.callTool({ name: 'write_file', arguments: { path: 'new.txt', content: 'x' } });
      expect(parseText(result).error.code).toBe('READ_ONLY');
      // dry_run does not lift read-only mode (M49).
      const read = parseText(await session.client.callTool({ name: 'read_file', arguments: { path: 'README.md' } }));
      for (const [name, args] of [
        ['write_file', { content: 'x' }],
        ['edit_file', { old_string: 'readme', new_string: 'x' }],
        ['multi_edit_file', { edits: [{ old_string: 'readme', new_string: 'x' }] }],
      ] as const) {
        const preview = await session.client.callTool({
          name,
          arguments: { path: 'README.md', expected_revision: read.revision, dry_run: true, ...args },
        });
        expect(parseText(preview).error.code, name).toBe('READ_ONLY');
      }
    } finally {
      await session.client.close();
    }
  });

  describe('CLI flags', () => {
    it('--check validates a single workspace and prints the summary to stderr only', async () => {
      const auditLog = path.join(fixture.outside, 'check-audit.jsonl');
      const result = await runCli(['--check'], {
        WORKSPACE_ROOT: fixture.root,
        WORKSPACE_MODE: 'read-write',
        WORKSPACE_MAX_DEPTH: '2',
        WORKSPACE_AUDIT_LOG: auditLog,
        WORKSPACE_EXTRA_DENY_PATTERNS: 'README*',
      });
      expect(result).toMatchObject({ code: 0, stdout: '' });
      const lines = result.stderr.trimEnd().split('\n');
      const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string };
      expect(lines[0]).toBe(`private-workspace-mcp ${pkg.version}+${expectedBuild}: configuration OK (WORKSPACE_ROOT)`);
      expect(lines).toContain(`workspace "workspace" read-write ${await realpath(fixture.root)}`);
      expect(result.stderr).toContain('max_depth=2');
      expect(lines).toContain(`audit: file ${path.join(await realpath(fixture.outside), 'check-audit.jsonl')} (rotate at 10485760 bytes)`);
      expect(result.stderr).toMatch(/^deny: \d+ default patterns, extra: README\*$/m);
      expect(result.stderr).not.toContain('listening on stdio');
      // Checking must not create the audit file.
      await expect(stat(auditLog)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('--check lists every workspace with its own mode', async () => {
      const other = await createFixture();
      try {
        const result = await runCli(['--check'], {
          WORKSPACE_ROOTS: `api=${fixture.root},web=${other.root}`,
          WORKSPACE_READ_WRITE: 'web',
        });
        expect(result).toMatchObject({ code: 0, stdout: '' });
        const lines = result.stderr.trimEnd().split('\n');
        expect(lines[0]).toMatch(/configuration OK \(WORKSPACE_ROOTS\)$/);
        expect(lines).toContain(`workspace "api" read-only ${await realpath(fixture.root)}`);
        expect(lines).toContain(`workspace "web" read-write ${await realpath(other.root)}`);
        expect(lines).toContain('audit: stderr');
        expect(result.stderr).toMatch(/^deny: \d+ default patterns$/m);
      } finally {
        await other.cleanup();
      }
    });

    it('--check fails with the same message as startup on invalid configuration', async () => {
      const env = { WORKSPACE_ROOT: fixture.root, WORKSPACE_READ_WRITE: 'web' };
      const checked = await runCli(['--check'], env);
      const started = await runCli([], env);
      expect(checked).toMatchObject({ code: 1, stdout: '' });
      expect(started).toMatchObject({ code: 1, stdout: '' });
      expect(checked.stderr).toBe(started.stderr);
      expect(checked.stderr).toBe('private-workspace-mcp: invalid configuration: WORKSPACE_READ_WRITE requires WORKSPACE_ROOTS; use WORKSPACE_MODE with WORKSPACE_ROOT\n');
    });

    // Permission bits do not restrict root, and Windows access() ignores ACLs.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      '--check fails when the audit file or its directory is not writable, without creating it',
      async () => {
        const dir = path.join(fixture.outside, 'audit-ro');
        await mkdir(dir);
        const existing = path.join(fixture.outside, 'audit-ro.jsonl');
        await writeFile(existing, '');
        await chmod(existing, 0o400);
        await chmod(dir, 0o500);
        try {
          const inDir = await runCli(['--check'], { WORKSPACE_ROOT: fixture.root, WORKSPACE_AUDIT_LOG: path.join(dir, 'audit.jsonl') });
          expect(inDir).toEqual({
            code: 1,
            stdout: '',
            stderr: 'private-workspace-mcp: invalid configuration: WORKSPACE_AUDIT_LOG parent directory is not writable (EACCES)\n',
          });
          await expect(stat(path.join(dir, 'audit.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });

          const file = await runCli(['--check'], { WORKSPACE_ROOT: fixture.root, WORKSPACE_AUDIT_LOG: existing });
          expect(file).toEqual({
            code: 1,
            stdout: '',
            stderr: 'private-workspace-mcp: invalid configuration: WORKSPACE_AUDIT_LOG is not writable (EACCES)\n',
          });
        } finally {
          await chmod(dir, 0o700);
          await chmod(existing, 0o600);
        }
      },
    );

    it('--version prints the package.json version without reading configuration', async () => {
      const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string };
      const result = await runCli(['--version']);
      expect(result).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: '' });
    });

    it.each([
      ['an unknown flag', ['--nope']],
      ['a positional argument', ['serve']],
      ['a value on a boolean flag', ['--check=yes']],
      ['conflicting flags', ['--check', '--version']],
    ])('rejects %s with usage and exit 2', async (_label, args) => {
      const result = await runCli(args, { WORKSPACE_ROOT: fixture.root });
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Usage: private-workspace-mcp [--http] [--check] | --version');
      expect(result.stderr).not.toContain('listening on stdio');
    });
  });

  it('refuses to start without a valid workspace root', async () => {
    const child = spawn(process.execPath, serverArgs, {
      cwd: projectRoot,
      env: { ...getDefaultEnvironment(), WORKSPACE_ROOT: 'relative/path' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const [code] = await once(child, 'exit');
    expect(code).not.toBe(0);
    expect(stdout).toBe('');
  });

  it('announces its version and build on stderr when it starts serving', async () => {
    const child = spawn(process.execPath, serverArgs, {
      cwd: projectRoot,
      env: { ...getDefaultEnvironment(), WORKSPACE_ROOT: fixture.root },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    await new Promise<void>((resolve) => {
      const check = () => (stderr.includes('listening on stdio') ? resolve() : setTimeout(check, 20));
      check();
    });
    const exited = once(child, 'exit');
    child.stdin?.end();
    await exited;

    const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string };
    const name = path.basename(fixture.root);
    expect(stderr.split('\n')).toContain(
      `private-workspace-mcp ${pkg.version}+${expectedBuild} listening on stdio (workspace "${name}", read-only)`,
    );
  });

  it.each(stopCases)('exits cleanly when %s', async (_label, stop) => {
    const child = spawn(process.execPath, serverArgs, {
      cwd: projectRoot,
      env: { ...getDefaultEnvironment(), WORKSPACE_ROOT: fixture.root },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    await new Promise<void>((resolve) => {
      const check = () => (stderr.includes('listening on stdio') ? resolve() : setTimeout(check, 20));
      check();
    });

    const exited = once(child, 'exit');
    stop(child);
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit')), 5000));
    const [code] = (await Promise.race([exited, timeout])) as [number | null];
    expect(code).toBe(0);
  });
});
