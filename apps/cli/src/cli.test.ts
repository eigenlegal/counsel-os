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
    const home = mkdtempSync(join(tmpdir(), 'counsel-v2-cli-home-'));
    const origHome = process.env['COUNSEL_OS_HOME'];
    const origSecrets = process.env['COUNSEL_OS_SECRETS'];
    process.env['COUNSEL_OS_HOME'] = home;
    process.env['COUNSEL_OS_SECRETS'] = 'file';
    try {
      expect(await runCli(['version'])).toBe(0);
      expect(await runCli(['docket', '--workspace', dir, '--json'])).toBe(0);
      expect(await runCli(['ask', '--workspace', dir, '--fake', 'Summarize this NDA'])).toBe(0);
      expect(await runCli(['--help'])).toBe(0);
    } finally {
      if (origHome === undefined) delete process.env['COUNSEL_OS_HOME'];
      else process.env['COUNSEL_OS_HOME'] = origHome;
      if (origSecrets === undefined) delete process.env['COUNSEL_OS_SECRETS'];
      else process.env['COUNSEL_OS_SECRETS'] = origSecrets;
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('C3 regression: real `counsel-os mcp` stdio process stays alive and serves initialize + tools/list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counsel-v2-mcp-cli-'));
    const home = mkdtempSync(join(tmpdir(), 'counsel-v2-mcp-cli-home-'));
    const entry = new URL('./index.ts', import.meta.url).pathname;
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) childEnv[k] = v;
    }
    childEnv['COUNSEL_OS_HOME'] = home;
    childEnv['COUNSEL_OS_SECRETS'] = 'file';
    const transport = new StdioClientTransport({
      command: 'bun',
      args: [entry, 'mcp', '--workspace', dir],
      env: childEnv,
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
      rmSync(home, { recursive: true, force: true });
    }
  });
});
