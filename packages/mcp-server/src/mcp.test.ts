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
  test('exposes tools, resources, and prompts while dynamically hiding local_only and enterprise_only matters (C2, H1, H3)', async () => {
    const secret = engine.createMatter({ title: 'Secret Local', locality: 'local_only' });
    const ent = engine.createMatter({ title: 'Enterprise Deal', locality: 'enterprise_only' });
    const pub = engine.createMatter({ title: 'Public MSA', locality: 'standard' });
    engine.workspace.writeText(`matters/${secret.id}/notes.md`, 'UltraSecretMcpToken777');
    engine.workspace.writeText(`matters/${ent.id}/notes.md`, 'EnterpriseOnlySecret888');
    engine.workspace.writeText(`matters/${pub.id}/notes.md`, 'PublicMsaContent123');
    // H1: loose single-file matter added on disk with stays_local: true
    engine.workspace.writeText('matters/Solo.md', '---\nstays_local: true\n---\nSoloSecret999');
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
      expect(tools.some(t => t.name === 'public_web_fetch')).toBe(true);

      // Resources hide BOTH local_only AND enterprise_only matters (H3)
      const mattersRes = await client.readResource({ uri: 'counsel://matters' });
      const text = mattersRes.contents[0] && 'text' in mattersRes.contents[0] ? mattersRes.contents[0].text : '';
      expect(text).toContain(pub.id);
      expect(text).not.toContain(secret.id);
      expect(text).not.toContain(ent.id);

      // C2: tighten public matter to local_only AFTER MCP started — must immediately block reads
      engine.updateMatterPolicy(pub.id, { locality: 'local_only' });
      const readTightened = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${pub.id}/notes.md` },
      });
      expect(readTightened.isError).toBe(true);

      // H1: single-file stays_local matter is blocked
      const readSolo = await client.callTool({ name: 'workspace_read', arguments: { path: 'matters/Solo.md' } });
      expect(readSolo.isError).toBe(true);

      // Direct read of local_only matter fails closed (including uppercase)
      const readSecret = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${secret.id.toUpperCase()}/notes.md` },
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

  test('Blocker 3: allowLocalMatters=true allows reading local_only matters while blocking all cloud tools', async () => {
    const secret = engine.createMatter({ title: 'Local Only Matter', locality: 'local_only' });
    engine.workspace.writeText(`matters/${secret.id}/notes.md`, 'LOCAL-OK-123');

    const server = createCounselMcpServer(engine, { allowLocalMatters: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'local-host', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.some(t => t.name === 'workspace_read')).toBe(true);
      // Cloud tools must be absent under local_only policy so local_only text can never leak
      expect(tools.some(t => t.name === 'web_search')).toBe(false);
      expect(tools.some(t => t.name === 'public_web_fetch')).toBe(false);
      expect(tools.some(t => t.name === 'ecfr_lookup')).toBe(false);

      const res = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${secret.id}/notes.md` },
      });
      expect(res.isError).toBeFalsy();
      expect(JSON.stringify(res.content)).toContain('LOCAL-OK-123');
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('F1: counsel://practice resource and practice/library/* tools enforce stays_local for cloud vs local MCP hosts', async () => {
    engine.workspace.writeText(
      'practice/practice.md',
      '---\nstays_local: true\nlocality: local_only\n---\n\n# Your Practice\nMCP_PRACTICE_CANARY\n',
    );
    engine.workspace.writeText(
      'practice/library/nda.md',
      '---\nstays_local: true\nlocality: local_only\n---\n\n# NDA\nMCP_LIB_CANARY\n',
    );
    await engine.reindex();

    // Cloud MCP client (default allowLocalMatters: false) cannot read counsel://practice, tools, or search
    const cloudServer = createCounselMcpServer(engine, { allowLocalMatters: false });
    const [cClientT, cServerT] = InMemoryTransport.createLinkedPair();
    const cloudClient = new Client({ name: 'cloud-mcp', version: '1.0.0' });
    await Promise.all([cloudServer.connect(cServerT), cloudClient.connect(cClientT)]);
    try {
      await expect(cloudClient.readResource({ uri: 'counsel://practice' })).rejects.toThrow(/local_only|Access denied/i);

      const readPrac = await cloudClient.callTool({
        name: 'workspace_read',
        arguments: { path: 'practice/practice.md' },
      });
      expect(readPrac.isError).toBe(true);

      const readLib = await cloudClient.callTool({
        name: 'workspace_read',
        arguments: { path: 'practice/library/nda.md' },
      });
      expect(readLib.isError).toBe(true);

      const search = await cloudClient.callTool({
        name: 'workspace_search',
        arguments: { query: 'MCP_PRACTICE_CANARY' },
      });
      expect(JSON.stringify(search.content)).not.toContain('MCP_PRACTICE_CANARY');
    } finally {
      await cloudClient.close();
      await cloudServer.close();
    }

    // Local MCP host (allowLocalMatters: true) CAN read local_only Practice & library cleanly
    const localServer = createCounselMcpServer(engine, { allowLocalMatters: true });
    const [lClientT, lServerT] = InMemoryTransport.createLinkedPair();
    const localClient = new Client({ name: 'local-mcp', version: '1.0.0' });
    await Promise.all([localServer.connect(lServerT), localClient.connect(lClientT)]);
    try {
      const pracRes = await localClient.readResource({ uri: 'counsel://practice' });
      const text = pracRes.contents[0] && 'text' in pracRes.contents[0] ? pracRes.contents[0].text : '';
      expect(text).toContain('MCP_PRACTICE_CANARY');

      const readLib = await localClient.callTool({
        name: 'workspace_read',
        arguments: { path: 'practice/library/nda.md' },
      });
      expect(readLib.isError).toBeFalsy();
      expect(JSON.stringify(readLib.content)).toContain('MCP_LIB_CANARY');
    } finally {
      await localClient.close();
      await localServer.close();
    }
  });
});
