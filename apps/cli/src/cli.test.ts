import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runCli } from './index';

describe('@counsel-os/cli', () => {
  test('runs version, docket, and fake ask end-to-end through the unified engine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counsel-v2-cli-'));
    try {
      expect(await runCli(['version'])).toBe(0);
      expect(await runCli(['docket', '--workspace', dir, '--json'])).toBe(0);
      expect(await runCli(['ask', '--workspace', dir, '--fake', 'Summarize this NDA'])).toBe(0);
      expect(await runCli(['--help'])).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('C3 regression: real `counsel-os mcp` stdio process stays alive and serves initialize + tools/list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counsel-v2-mcp-cli-'));
    const entry = new URL('./index.ts', import.meta.url).pathname;
    const transport = new StdioClientTransport({
      command: 'bun',
      args: [entry, 'mcp', '--workspace', dir],
    });
    const client = new Client({ name: 'cli-mcp-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.some(t => t.name === 'workspace_search')).toBe(true);
      expect(tools.some(t => t.name === 'docx_read')).toBe(true);
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
