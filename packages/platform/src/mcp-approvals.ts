import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ExternalMcpServerConfig } from '@counsel-os/contracts';
import { writeFileAtomic } from './atomic-write';
import { counselHome } from './home';
import { canonicalVaultPath } from './vaults';

/**
 * Approvals of external MCP servers, stored on this machine and OUTSIDE every vault.
 *
 * A vault folder can come from a different person (a download, a shared drive, a git clone). Its
 * `vault.json` can name any command, so that file is a request and never a permission. Counsel OS starts
 * a server only after the operator approved the exact configuration for that vault folder (C1).
 */
const McpApproval = z.object({
  vaultPath: z.string().min(1),
  serverId: z.string().min(1),
  configHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The operator states that this server keeps data on this machine. */
  locality: z.enum(['local', 'cloud']).default('cloud'),
  enterpriseApproved: z.boolean().default(false),
  mutating: z.boolean().default(true),
  approvedAt: z.string(),
});
export type McpApproval = z.infer<typeof McpApproval>;

/** What the operator allows an approved server to do. */
export type McpApprovalGrant = Pick<McpApproval, 'locality' | 'enterpriseApproved' | 'mutating'>;

export function mcpApprovalsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(counselHome(env), 'mcp-approvals.json');
}

/**
 * SHA-256 of everything that decides what runs or where data goes. The environment contributes its
 * variable names only: a changed value (a rotated token) keeps the approval, a new variable does not.
 */
export function mcpServerConfigHash(
  cfg: Pick<ExternalMcpServerConfig, 'transport' | 'command' | 'args' | 'url'>,
  envKeys: readonly string[] = [],
): string {
  const identity = {
    transport: cfg.transport,
    command: cfg.command ?? null,
    args: cfg.args ?? [],
    envKeys: [...new Set(envKeys)].sort(),
    url: cfg.url ?? null,
  };
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** Reads the approvals. A file that is missing or damaged gives no approvals. */
export function loadMcpApprovals(env: NodeJS.ProcessEnv = process.env): McpApproval[] {
  const file = mcpApprovalsPath(env);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { approvals?: unknown };
    if (!Array.isArray(raw?.approvals)) return [];
    return raw.approvals.flatMap(item => {
      const parsed = McpApproval.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

function saveMcpApprovals(approvals: McpApproval[], env: NodeJS.ProcessEnv): void {
  writeFileAtomic(mcpApprovalsPath(env), `${JSON.stringify({ version: 1, approvals }, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  });
}

/** The approval of this exact configuration in this vault folder, or `null`. */
export function findMcpApproval(
  workspaceRoot: string,
  serverId: string,
  configHash: string,
  env: NodeJS.ProcessEnv = process.env,
): McpApproval | null {
  const vaultPath = canonicalVaultPath(workspaceRoot);
  return (
    loadMcpApprovals(env).find(
      a => a.vaultPath === vaultPath && a.serverId === serverId && a.configHash === configHash,
    ) ?? null
  );
}

/** Records the operator's approval. It replaces an earlier approval of the same server in this vault. */
export function approveMcpServer(
  workspaceRoot: string,
  serverId: string,
  configHash: string,
  grant: McpApprovalGrant,
  env: NodeJS.ProcessEnv = process.env,
): McpApproval {
  const vaultPath = canonicalVaultPath(workspaceRoot);
  const approval = McpApproval.parse({
    vaultPath,
    serverId,
    configHash,
    ...grant,
    approvedAt: new Date().toISOString(),
  });
  const others = loadMcpApprovals(env).filter(a => a.vaultPath !== vaultPath || a.serverId !== serverId);
  saveMcpApprovals([...others, approval], env);
  return approval;
}

/** Removes the approval of a server in this vault. Returns false when there was none. */
export function revokeMcpServer(
  workspaceRoot: string,
  serverId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const vaultPath = canonicalVaultPath(workspaceRoot);
  const approvals = loadMcpApprovals(env);
  const kept = approvals.filter(a => a.vaultPath !== vaultPath || a.serverId !== serverId);
  if (kept.length === approvals.length) return false;
  saveMcpApprovals(kept, env);
  return true;
}
