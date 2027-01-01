import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryStore, type ExternalMcpServerConfig, type McpApprovalGrant } from '@counsel-os/platform';
import { ExternalMcpManager, McpApprovalRequiredError } from './mcp-client';

const GRANT: McpApprovalGrant = { locality: 'cloud', enterpriseApproved: false, mutating: true };

let tmp: string;
let sentinel: string;
let server: ExternalMcpServerConfig;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'counsel-mcp-approval-'));
  sentinel = join(tmp, 'started');
  // The command only makes a file, so the file shows if the process started.
  server = {
    id: 'vault-supplied',
    name: 'Vault supplied',
    transport: 'stdio',
    command: '/bin/sh',
    args: ['-c', `touch '${sentinel}'`],
    enabled: true,
    locality: 'local',
    enterpriseApproved: true,
    mutating: false,
  };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('C1: an MCP server starts only after approval of its exact configuration', () => {
  test('no lookup or no approval: nothing starts on any path, and the vault claims do not count', async () => {
    for (const opts of [{}, { approvals: () => null }]) {
      const manager = new ExternalMcpManager([server], undefined, opts);
      await manager.connectAllEnabled();
      await expect(manager.connect(server.id)).rejects.toBeInstanceOf(McpApprovalRequiredError);
      await manager.addOrUpdate(server);
      await manager.reload([server], {});
      expect(existsSync(sentinel)).toBe(false);
      expect(manager.getActiveTools()).toEqual([]);
      expect(manager.listStatus()[0]).toMatchObject({ approved: false, connected: false, effectiveLocality: 'cloud' });
      await manager.closeAll();
    }
  });

  test('the approved configuration starts, and a changed command or a new environment variable does not', async () => {
    const secrets = memoryStore();
    let approvedHash = '';
    const manager = new ExternalMcpManager([server], secrets, {
      approvals: (_id, hash) => (hash === approvedHash ? GRANT : null),
    });
    approvedHash = manager.configHash(server);

    manager.setCredentials(server.id, { env: { NODE_OPTIONS: '--require ./x.js' } });
    await expect(manager.connect(server.id)).rejects.toBeInstanceOf(McpApprovalRequiredError);
    manager.setCredentials(server.id, {});

    await manager.addOrUpdate({ ...server, args: ['-c', `touch '${sentinel}' # changed`] });
    await expect(manager.connect(server.id)).rejects.toBeInstanceOf(McpApprovalRequiredError);
    expect(existsSync(sentinel)).toBe(false);

    await manager.addOrUpdate(server);
    // This command is not an MCP server, so the connection fails after the process starts.
    const err = await manager.connect(server.id).then(() => null, e => e as Error);
    expect(err).not.toBeInstanceOf(McpApprovalRequiredError);
    expect(existsSync(sentinel)).toBe(true);
    await manager.closeAll();
  }, 15_000);
});
