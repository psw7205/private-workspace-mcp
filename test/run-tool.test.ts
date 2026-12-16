import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';

import type { AuditEntry, AuditRecord } from '../src/audit/audit-log.js';
import { loadConfig } from '../src/config/config.js';
import { WorkspaceError } from '../src/errors/errors.js';
import { createServerFactory } from '../src/server/server.js';
import { runTool } from '../src/tools/run-tool.js';
import { createFixture } from './helpers.js';

function setup(timeoutMs = 1000) {
  const records: AuditRecord[] = [];
  const options = { tool: 'read_file', path: 'src/a.ts', requestId: 7, timeoutMs, audit: (record: AuditRecord) => records.push(record) };
  return { records, options };
}

describe('runTool', () => {
  it('returns structured content and audits success with byte counts', async () => {
    const { records, options } = setup();
    const result = await runTool(options, async () => ({ result: { content: 'secret body' }, bytesRead: 11 }));

    expect(result).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ content: 'secret body' }) }],
      structuredContent: { content: 'secret body' },
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ request_id: '7', tool: 'read_file', path: 'src/a.ts', ok: true, bytes_read: 11 });
    expect(typeof records[0]?.timestamp).toBe('string');
    expect(typeof records[0]?.duration_ms).toBe('number');
    expect(JSON.stringify(records)).not.toContain('secret body');
  });

  it('maps WorkspaceError to an isError result with its code', async () => {
    const { records, options } = setup();
    const result = await runTool(options, async () => {
      throw new WorkspaceError('REVISION_CONFLICT', 'src/a.ts changed since it was read');
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      error: { code: 'REVISION_CONFLICT', message: 'src/a.ts changed since it was read' },
    });
    expect(records[0]).toMatchObject({ ok: false, error_code: 'REVISION_CONFLICT' });
  });

  it('hides unexpected error details behind INTERNAL_ERROR', async () => {
    const { records, options } = setup();
    const result = await runTool(options, async () => {
      throw Object.assign(new Error("EIO: i/o error, open '/srv/private/file'"), { code: 'EIO' });
    });

    const text = (result.content[0] as { text: string }).text;
    expect(result.isError).toBe(true);
    expect(JSON.parse(text).error.code).toBe('INTERNAL_ERROR');
    expect(text).not.toContain('/srv/private');
    expect(records[0]).toMatchObject({ ok: false, error_code: 'INTERNAL_ERROR', error_detail: 'EIO' });
    expect(JSON.stringify(records)).not.toContain('/srv/private');
  });

  it('times out slow operations', async () => {
    const { records, options } = setup(20);
    const result = await runTool(options, () => new Promise<never>(() => undefined));

    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text).error.code).toBe('TIMEOUT');
    expect(records[0]).toMatchObject({ ok: false, error_code: 'TIMEOUT' });
  });

  it('aborts the operation signal when it times out', async () => {
    const { options } = setup(20);
    let signal: AbortSignal | undefined;
    await runTool(options, (received) => {
      signal = received;
      return new Promise<never>(() => undefined);
    });
    expect(signal?.aborted).toBe(true);
  });

  it('keeps the TIMEOUT result when the operation rejects after the abort', async () => {
    const { records, options } = setup(20);
    let late: Promise<unknown> | undefined;
    const result = await runTool(options, (signal) => {
      const operation = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(new WorkspaceError('REVISION_CONFLICT', 'late failure')));
      });
      late = operation.catch(() => undefined);
      return operation;
    });
    await late;

    expect(JSON.parse((result.content[0] as { text: string }).text).error.code).toBe('TIMEOUT');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ ok: false, error_code: 'TIMEOUT' });
  });
});

describe('createServerFactory auth audit context', () => {
  it('attaches subject and client_id to tool audit records when authInfo is present, and omits them otherwise', async () => {
    const fixture = await createFixture();
    try {
      const config = await loadConfig({ WORKSPACE_ROOT: fixture.root });
      const records: AuditEntry[] = [];
      const factory = createServerFactory(config, (entry) => records.push(entry));

      const callWith = async (ctx?: { era: 'modern' | 'legacy'; authInfo?: { token: string; clientId: string; scopes: string[]; extra?: Record<string, unknown> } }) => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = factory(ctx);
        const client = new Client({ name: 'pwmcp-test', version: '0.0.0' });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        await client.callTool({ name: 'get_workspace_info', arguments: {} });
        await client.close();
        await server.close();
      };

      await callWith();
      await callWith({
        era: 'modern',
        authInfo: { token: 'secret-token-never-logged', clientId: 'gemini-client', scopes: ['mcp:read'], extra: { subject: 'auth0|owner-1' } },
      });

      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ event: 'tool_call', tool: 'get_workspace_info', ok: true });
      expect(records[0]).not.toHaveProperty('subject');
      expect(records[0]).not.toHaveProperty('client_id');

      expect(records[1]).toMatchObject({
        event: 'tool_call',
        tool: 'get_workspace_info',
        ok: true,
        subject: 'auth0|owner-1',
        client_id: 'gemini-client',
      });
      expect(JSON.stringify(records)).not.toContain('secret-token-never-logged');
    } finally {
      await fixture.cleanup();
    }
  });
});
