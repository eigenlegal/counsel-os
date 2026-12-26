import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CounselEngine } from '@counsel-os/engine';
import { createCounselMcpServer } from './index';

let root: string;
let engine: CounselEngine;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-mcp-'));
  engine = new CounselEngine({ workspaceRoot: root });
});

afterEach(() => {
  engine.close();
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/mcp-server', () => {
  test('exposes tools, resources, and prompts while hiding local_only matters from cloud MCP clients by default', async () => {
    const secret = engine.createMatter({ title: 'Secret Local', locality: 'local_only' });
    const pub = engine.createMatter({ title: 'Public MSA', locality: 'standard' });
    engine.workspace.writeText(`matters/${secret.id}/notes.md`, 'UltraSecretMcpToken777');
    engine.workspace.writeText(`matters/${pub.id}/notes.md`, 'PublicMsaContent123');
    await engine.reindex();

    const server = createCounselMcpServer(engine, { allowLocalMatters: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.some(t => t.name === 'workspace_search')).toBe(true);
      expect(tools.some(t => t.name === 'docx_apply_redlines')).toBe(true);
      expect(tools.some(t => t.name === 'courtlistener_search')).toBe(true);
      expect(tools.some(t => t.name === 'edgar_search')).toBe(true);

      // Resources hide local_only matters
      const mattersRes = await client.readResource({ uri: 'counsel://matters' });
      const text = mattersRes.contents[0] && 'text' in mattersRes.contents[0] ? mattersRes.contents[0].text : '';
      expect(text).toContain(pub.id);
      expect(text).not.toContain(secret.id);

      // Tool search cannot leak local_only content
      const searchRes = await client.callTool({ name: 'workspace_search', arguments: { query: 'UltraSecretMcpToken777' } });
      expect(JSON.stringify(searchRes)).not.toContain('UltraSecretMcpToken777');

      // Direct read of local_only matter fails closed
      const readSecret = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${secret.id}/notes.md` },
      });
      expect(readSecret.isError).toBe(true);

      // Prompts exist
      const { prompts } = await client.listPrompts();
      expect(prompts.map(p => p.name)).toContain('review-contract');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
