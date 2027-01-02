#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AutonomyCeiling,
  CredentialScope,
  escapeUntrustedText,
  MatterLocality,
  VaultId,
  VaultKind,
} from '@counsel-os/contracts';
import { DAEMON_VERSION, exportVaultZip, loadWorkspaceRuntime, startDaemon, StateDb, WorkspaceStore } from '@counsel-os/daemon';
import {
  applyRedlines,
  autoRegisterPdfResources,
  checkDocx,
  checkText,
  compareDocuments,
  compareOutputName,
  detectFormat,
  diffRounds,
  docxToMarkdown,
  extractRedlines,
  openDocx,
  redlineOutputName,
  renderReport,
} from '@counsel-os/documents';
import { CounselEngine, generateEvalSuite, loadEvalSuite, runEvalSuite } from '@counsel-os/engine';
import { DisengagementCategory, KernelStore } from '@counsel-os/kernel';
import {
  createDefaultProcessRegistries,
  ProcessRunner,
} from '@counsel-os/processes';
import { runMcpStdio } from '@counsel-os/mcp-server';
import {
  approveMcpServer,
  attestLoopbackBaseUrl,
  createVault,
  isLoopbackBaseUrlAttested,
  loadLoopbackAttestations,
  loadVaultManifest,
  loadVaultRegistry,
  loadVaultRegistryWithStatus,
  normalizeLoopbackAttestationUrl,
  readKey,
  removeVaultFromRegistry,
  resolveVaultRefStrict,
  revokeLoopbackBaseUrl,
  revokeMcpServer,
  sanitizeVaultManifest,
  VaultAlreadyExistsError,
  VaultPrivacyDowngradeError,
} from '@counsel-os/platform';
import {
  createDirectDriver,
  FakeDriver,
  normalizeOllamaBaseURL,
  probeProviders,
  ProviderRouter,
  refreshOllamaDriversLocality,
} from '@counsel-os/providers';

function defaultWorkspaceDir(): string {
  if (process.env['COUNSEL_OS_WORKSPACE']) return process.env['COUNSEL_OS_WORKSPACE'];
  const reg = loadVaultRegistry();
  if (reg.activeVaultId) {
    const active = reg.vaults.find(v => v.id === reg.activeVaultId);
    if (active && existsSync(active.path)) return active.path;
  }
  return join(homedir(), 'Documents', 'Counsel OS');
}

const HELP_TEXT = `counsel-os ${DAEMON_VERSION}

Usage:
  counsel-os serve [--vault <id|name> | --workspace <dir>] [--port <n>] [--fake]
  counsel-os mcp [--vault <id|name> | --workspace <dir>] [--allow-local-matters] [--read-only]
  counsel-os mcp list [--vault <id|name> | --workspace <dir>] [--json]
  counsel-os mcp approve <server-id> --config-hash <sha256> [--locality local|cloud] [--enterprise-approved] [--read-only] [--vault <id|name> | --workspace <dir>]
  counsel-os mcp revoke <server-id> [--vault <id|name> | --workspace <dir>]
  counsel-os ask [--vault <id|name> | --workspace <dir>] [--matter <id>] [--provider <vendor/model>] "<prompt>"
  counsel-os run <process> --vault <id|name> --matter <id> [--provider <vendor/model>] [--run-id <id>] [--force-gate] [--json]
  counsel-os process list|run|status|approve|decide [--vault <id|name> | --workspace <dir>] [--matter <id>] [--json]
  counsel-os docket [--vault <id|name> | --workspace <dir>] [--days <n>] [--json]
  counsel-os disengagements [--vault <id|name> | --workspace <dir>] [--task <taskClass>] [--matter <id>] [--days <n>] [--json]
  counsel-os eval generate [--vault <id|name> | --workspace <dir>] [--use-model] [--json]
  counsel-os eval run [--vault <id|name> | --workspace <dir>] [--providers <id1,id2>] [--fake] [--json]
  counsel-os vault list [--json]
  counsel-os vault create <name> --path <dir> [--kind company|client|personal] [--principal <text>] [--locality standard|enterprise_only|local_only] [--autonomy L1|L2|L3] [--credential-scope isolated|shared_local_only] [--confirm-privacy-downgrade] [--json]
  counsel-os vault remove <id|name> [--confirm-privacy-downgrade] [--json]
  counsel-os vault export [--vault <id|name> | --workspace <dir>] [--out <file.zip>] [--json]
  counsel-os providers [--vault <id|name> | --workspace <dir>] [--json]
  counsel-os providers attest <loopback-url> [--json]
  counsel-os providers revoke <loopback-url> [--json]
  counsel-os providers attestations [--json]
  counsel-os docx read|extract|check|apply|compare|rounds ...
  counsel-os version`;

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`--${flag} must be a positive integer (got "${raw}")`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--${flag} must be a positive integer (got "${raw}")`);
  return n;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`--port must be an integer between 0 and 65535 (got "${raw}")`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
    throw new Error(`--port must be an integer between 0 and 65535 (got "${raw}")`);
  }
  return n;
}

async function readInitialTokenFromStdin(timeoutMs = 5000): Promise<string> {
  return new Promise<string>((resolveToken, rejectToken) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      rejectToken(new Error('Timed out waiting for daemon auth token on stdin.'));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        cleanup();
        try {
          const parsed = JSON.parse(line) as { token?: unknown };
          if (typeof parsed.token === 'string' && parsed.token.length >= 16) {
            resolveToken(parsed.token);
            return;
          }
        } catch {
          if (line.length >= 16) {
            resolveToken(line);
            return;
          }
        }
        rejectToken(new Error('Invalid daemon token received on stdin.'));
      }
    };
    const onEnd = () => {
      cleanup();
      rejectToken(new Error('stdin closed before daemon token was received.'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
    };
    process.stdin.resume();
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
  });
}

function nextFreeOutputPath(makeName: (n: number) => string): string {
  for (let n = 1; n < 1000; n++) {
    const candidate = makeName(n);
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error('Could not allocate a free output filename.');
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = existsSync(a) ? realpathSync(a) : resolve(a);
  const rb = existsSync(b) ? realpathSync(b) : resolve(b);
  return ra === rb;
}

/**
 * `counsel-os mcp list|approve|revoke`. An approval needs the configuration hash, so the operator approves
 * the exact command or URL that `list` showed and not one that a vault file changed after that (C1).
 * Nothing here starts a server.
 */
function manageMcpApprovals(
  workspaceRoot: string,
  [sub, serverId]: string[],
  opts: { json: boolean; configHash?: string; locality?: string; enterpriseApproved: boolean; mutating: boolean },
): number {
  if (!existsSync(workspaceRoot)) {
    console.error(`Workspace not found: ${workspaceRoot}`);
    return 1;
  }
  const { mcpManager } = loadWorkspaceRuntime(workspaceRoot).persisted;
  const servers = mcpManager.listStatus();

  if (sub === 'list') {
    if (opts.json) {
      console.log(JSON.stringify(servers, null, 2));
      return 0;
    }
    if (servers.length === 0) console.log('This vault names no external MCP servers.');
    for (const s of servers) {
      // The text can come from a vault file of a different person. Show hidden and control characters.
      const target = s.transport === 'http' ? s.url : JSON.stringify([s.command, ...(s.args ?? [])]);
      console.log(`${s.approved ? '✓ approved    ' : '○ not approved'} ${escapeUntrustedText(s.id)} [${s.transport}]`);
      console.log(`    ${escapeUntrustedText(target ?? '')}`);
      console.log(`    config-hash ${s.configHash}`);
    }
    return 0;
  }

  if (sub !== 'approve' && sub !== 'revoke') {
    console.error(`Unknown mcp subcommand: ${sub}. Use "list", "approve", or "revoke".`);
    return 2;
  }
  if (!serverId) {
    console.error(`mcp ${sub} requires a server id.`);
    return 2;
  }

  if (sub === 'revoke') {
    const revoked = revokeMcpServer(workspaceRoot, serverId);
    console.log(revoked ? `Revoked the approval of "${serverId}".` : `"${serverId}" had no approval.`);
    return 0;
  }

  const locality = opts.locality ?? 'cloud';
  if (locality !== 'local' && locality !== 'cloud') {
    console.error(`--locality must be "local" or "cloud" for an MCP server (got "${locality}").`);
    return 2;
  }
  const server = servers.find(s => s.id === serverId);
  if (!server) {
    console.error(`Unknown MCP server: "${serverId}". Use "counsel-os mcp list" to see the servers of this vault.`);
    return 1;
  }
  if (opts.configHash !== server.configHash) {
    console.error(
      opts.configHash
        ? `The configuration of "${serverId}" does not match --config-hash. Use "counsel-os mcp list" to examine it again.`
        : 'mcp approve requires --config-hash <sha256>. Use "counsel-os mcp list" to examine the server and get its hash.',
    );
    return opts.configHash ? 1 : 2;
  }
  approveMcpServer(workspaceRoot, serverId, server.configHash, {
    locality,
    enterpriseApproved: opts.enterpriseApproved,
    mutating: opts.mutating,
  });
  console.log(`Approved "${serverId}" as a ${locality} server for this vault on this machine.`);
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  autoRegisterPdfResources();
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      allowNegative: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        workspace: { type: 'string' },
        vault: { type: 'string' },
        path: { type: 'string' },
        id: { type: 'string' },
        kind: { type: 'string' },
        principal: { type: 'string' },
        locality: { type: 'string' },
        autonomy: { type: 'string' },
        'credential-scope': { type: 'string' },
        'confirm-privacy-downgrade': { type: 'boolean' },
        'config-hash': { type: 'string' },
        'enterprise-approved': { type: 'boolean' },
        'actor-name': { type: 'string' },
        'actor-role': { type: 'string' },
        'run-id': { type: 'string' },
        'force-gate': { type: 'boolean' },
        decision: { type: 'string' },
        act: { type: 'string' },
        finding: { type: 'string' },
        clock: { type: 'string' },
        'corrected-date': { type: 'string' },
        'edited-content': { type: 'string' },
        'edited-file': { type: 'string' },
        category: { type: 'string' },
        rationale: { type: 'string' },
        'acknowledge-drift': { type: 'boolean' },
        port: { type: 'string' },
        provider: { type: 'string' },
        providers: { type: 'string' },
        'use-model': { type: 'boolean' },
        matter: { type: 'string' },
        task: { type: 'string' },
        days: { type: 'string' },
        json: { type: 'boolean' },
        fake: { type: 'boolean' },
        'stdin-token': { type: 'boolean' },
        'allow-local-matters': { type: 'boolean' },
        'read-only': { type: 'boolean' },
        out: { type: 'string' },
        author: { type: 'string' },
        track: { type: 'boolean', default: true },
        ours: { type: 'string' },
        theirs: { type: 'string' },
        base: { type: 'string' },
      },
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(HELP_TEXT);
    return 2;
  }

  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;

  if (values.help || !cmd || cmd === 'help') {
    console.log(HELP_TEXT);
    return 0;
  }

  if (values.workspace && values.vault) {
    console.error('Specify either --workspace <dir> or --vault <id|name>, not both.');
    return 2;
  }

  const resolveSelectedWorkspace = (): { ok: true; root: string } | { ok: false; code: number } => {
    if (values.vault) {
      const resolved = resolveVaultRefStrict(values.vault);
      if (resolved.status === 'ambiguous') {
        console.error(
          `Multiple vaults match "${values.vault}". Specify the exact vault id instead:\n` +
            resolved.matches
              .map(m => `  ${m.id}  ${m.path}${m.existsOnDisk ? '' : ' [MISSING FOLDER]'}`)
              .join('\n'),
        );
        return { ok: false, code: 1 };
      }
      if (resolved.status === 'not_found') {
        const reg = loadVaultRegistry();
        const available = reg.vaults.map(v => `${v.id} (${v.name})`).join(', ');
        console.error(
          `Unknown vault: "${values.vault}".${available ? ` Registered vaults: ${available}` : ' No vaults registered yet.'}`,
        );
        return { ok: false, code: 1 };
      }
      return { ok: true, root: resolve(resolved.entry.path) };
    }
    return { ok: true, root: resolve(values.workspace ?? defaultWorkspaceDir()) };
  };

  if (cmd === 'version') {
    console.log(`counsel-os ${DAEMON_VERSION}`);
    return 0;
  }

  if (cmd === 'vault') {
    const sub = rest[0] ?? 'list';
    if (sub === 'list') {
      const reg = loadVaultRegistryWithStatus();
      if (values.json) {
        console.log(JSON.stringify(reg, null, 2));
      } else if (reg.vaults.length === 0) {
        console.log('No vaults registered. Create one with: counsel-os vault create "<name>" --path <dir> --kind company|client|personal');
      } else {
        for (const v of reg.vaults) {
          const mark = reg.activeVaultId === v.id ? '*' : ' ';
          const missingTag = v.existsOnDisk ? '' : ' [MISSING FOLDER]';
          console.log(
            `${mark} ${v.id.padEnd(20)} [${v.kind.toUpperCase().padEnd(8)}] [${v.defaultLocality.padEnd(15)}] [${v.autonomyCeiling}] ${v.name}${missingTag} — ${v.path}`,
          );
        }
      }
      return 0;
    }

    if (sub === 'remove' || sub === 'forget') {
      const ref = rest.slice(1).join(' ').trim();
      if (!ref) {
        console.error('vault remove requires a vault id or name: counsel-os vault remove <id|name>');
        return 2;
      }
      const resolved = resolveVaultRefStrict(ref);
      if (resolved.status === 'ambiguous') {
        console.error(
          `Multiple vaults match the name "${ref}". Specify the exact vault id instead:\n` +
            resolved.matches
              .map(m => `  ${m.id}  ${m.path}${m.existsOnDisk ? '' : ' [MISSING FOLDER]'}`)
              .join('\n'),
        );
        return 1;
      }
      if (resolved.status === 'not_found') {
        console.error(`Vault "${ref}" was not found in the vault registry.`);
        return 1;
      }
      const entry = resolved.entry;
      const reg = loadVaultRegistry();
      if (reg.activeVaultId && reg.activeVaultId.toLowerCase() === entry.id.toLowerCase()) {
        console.error(
          `Cannot remove active vault "${entry.name}" (${entry.id}). Switch to another vault first.`,
        );
        return 1;
      }
      try {
        removeVaultFromRegistry(entry.id, {
          confirmPrivacyDowngrade: Boolean(values['confirm-privacy-downgrade']),
        });
      } catch (err) {
        if (err instanceof VaultPrivacyDowngradeError) {
          console.error(err.message);
          console.error('Re-run with --confirm-privacy-downgrade to confirm removing this vault entry.');
          return 1;
        }
        throw err;
      }
      if (values.json) {
        console.log(JSON.stringify({ removedVaultId: entry.id, registry: loadVaultRegistryWithStatus() }, null, 2));
      } else {
        console.log(`Removed vault "${entry.name}" (${entry.id}) from vault registry. Files on disk were not modified.`);
      }
      return 0;
    }

    if (sub === 'create') {
      const name = rest.slice(1).join(' ').trim();
      const targetPath = values.path ?? values.workspace;
      if (!name) {
        console.error('vault create requires a vault name: counsel-os vault create "<name>" --path <dir>');
        return 2;
      }
      if (!targetPath) {
        console.error('vault create requires --path <dir> (or --workspace <dir>).');
        return 2;
      }
      const kind = values.kind ? VaultKind.parse(values.kind) : 'personal';
      const defaultLocality = values.locality ? MatterLocality.parse(values.locality) : 'standard';
      const autonomyCeiling = values.autonomy ? AutonomyCeiling.parse(values.autonomy) : 'L2';
      const credentialScope = values['credential-scope']
        ? CredentialScope.parse(values['credential-scope'])
        : 'isolated';
      const id = values.id ? VaultId.parse(values.id) : undefined;
      const defaultActor = values['actor-name']
        ? {
            name: values['actor-name'].trim(),
            ...(values['actor-role'] ? { role: values['actor-role'].trim() } : {}),
          }
        : undefined;

      try {
        const created = createVault({
          path: targetPath,
          name,
          kind,
          ...(id ? { id } : {}),
          ...(values.principal ? { principal: values.principal } : {}),
          defaultLocality,
          autonomyCeiling,
          credentialScope,
          ...(defaultActor ? { defaultActor } : {}),
          ...(values['confirm-privacy-downgrade'] ? { confirmPrivacyDowngrade: true } : {}),
        });
        if (values.json) {
          console.log(JSON.stringify({ manifest: sanitizeVaultManifest(created.manifest), path: created.path }, null, 2));
        } else {
          console.log(
            `Created ${created.manifest.kind.toUpperCase()} vault "${created.manifest.name}" (${created.manifest.id}) at ${created.path}`,
          );
          console.log(
            `  Locality floor: ${created.manifest.defaultLocality} · Autonomy: ${created.manifest.autonomyCeiling} · Credentials: ${created.manifest.credentialScope}`,
          );
        }
        return 0;
      } catch (err) {
        if (err instanceof VaultAlreadyExistsError) {
          console.error(err.message);
          return 1;
        }
        if (err instanceof VaultPrivacyDowngradeError) {
          console.error(`${err.message} Use --confirm-privacy-downgrade to confirm it.`);
          return 1;
        }
        throw err;
      }
    }

    if (sub === 'export') {
      const sel = resolveSelectedWorkspace();
      if (!sel.ok) return sel.code;
      if (!existsSync(sel.root)) {
        console.error(`Workspace not found: ${sel.root}`);
        return 1;
      }
      const workspace = new WorkspaceStore(sel.root);
      const { manifest } = loadVaultManifest(workspace.root);
      const exported = exportVaultZip(workspace, manifest);
      const outPath = resolve(values.out ?? nextFreeOutputPath(n => join(process.cwd(), n === 1 ? exported.fileName : exported.fileName.replace(/\.zip$/i, `-${n}.zip`))));
      mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
      writeFileSync(outPath, exported.zipBytes, { flag: 'wx', mode: 0o600 });
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              output: outPath,
              fileName: exported.fileName,
              bytes: exported.zipBytes.byteLength,
              manifest: exported.manifest,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Exported sanitized vault "${exported.manifest.vaultName}" (${exported.manifest.kind}) -> ${outPath}`);
        console.log(`  Files: ${exported.manifest.fileCount} (${exported.zipBytes.byteLength} bytes) · SHA-256 inventory in EXPORT_MANIFEST.json`);
      }
      return 0;
    }

    console.error(`Unknown vault subcommand: ${sub}. Use "list", "create", "remove", or "export".`);
    return 2;
  }

  const selected = resolveSelectedWorkspace();
  if (!selected.ok) return selected.code;
  const workspaceRoot = selected.root;

  if (cmd === 'providers') {
    const sub = rest[0];
    if (sub === 'attest') {
      const rawUrl = rest[1];
      if (!rawUrl) {
        console.error('Usage: counsel-os providers attest <loopback-url> [--json]');
        return 2;
      }
      const normalizedInput = rawUrl.trim().replace(/\/+$/, '');
      const canonical = normalizeLoopbackAttestationUrl(
        normalizedInput.endsWith('/api') ? normalizedInput.slice(0, -4) : normalizedInput,
      );
      if (!canonical) {
        console.error(`Cannot attest "${rawUrl}": URL must be a valid loopback http:// or https:// endpoint.`);
        return 2;
      }
      const entry = attestLoopbackBaseUrl(canonical);
      if (values.json) {
        console.log(JSON.stringify(entry, null, 2));
      } else {
        console.log(`Attested local-only loopback gateway on this machine: ${entry.baseURL}`);
        console.log('Stored outside vaults in your Counsel OS machine config; revoke anytime with `counsel-os providers revoke`.');
      }
      return 0;
    }
    if (sub === 'revoke') {
      const rawUrl = rest[1];
      if (!rawUrl) {
        console.error('Usage: counsel-os providers revoke <loopback-url> [--json]');
        return 2;
      }
      const normalizedInput = rawUrl.trim().replace(/\/+$/, '');
      const target = normalizedInput.endsWith('/api') ? normalizedInput.slice(0, -4) : normalizedInput;
      const removed = revokeLoopbackBaseUrl(target);
      if (values.json) {
        console.log(JSON.stringify({ baseURL: target, revoked: removed }, null, 2));
      } else {
        console.log(
          removed
            ? `Revoked local-only loopback attestation for ${target}.`
            : `No per-machine loopback attestation found for ${target}.`,
        );
      }
      return 0;
    }
    if (sub === 'attestations') {
      const list = loadLoopbackAttestations();
      if (values.json) {
        console.log(JSON.stringify(list, null, 2));
      } else if (list.length === 0) {
        console.log('No custom loopback gateways attested on this machine.');
      } else {
        for (const a of list) {
          console.log(`✓ ${a.baseURL} (attested ${a.attestedAt})`);
        }
      }
      return 0;
    }

    const runtime = loadWorkspaceRuntime(workspaceRoot);
    const ollamaHostRaw = runtime.effectiveEnv['OLLAMA_HOST'] ?? 'http://127.0.0.1:11434';
    const ollamaHostUrl = normalizeOllamaBaseURL(
      ollamaHostRaw.startsWith('http') ? ollamaHostRaw : `http://${ollamaHostRaw}`,
    );
    const reports = await probeProviders({
      secrets: runtime.vaultSecrets,
      env: runtime.effectiveEnv,
      attestLocalOnly: isLoopbackBaseUrlAttested(ollamaHostUrl),
    });
    if (values.json) {
      console.log(JSON.stringify(reports, null, 2));
    } else {
      for (const r of reports) {
        const mark = r.configured ? '✓' : '○';
        console.log(`${mark} ${r.name.padEnd(28)} [${r.locality.padEnd(5)}] ${r.statusMessage}`);
      }
    }
    return 0;
  }

  if (cmd === 'eval') {
    if ((values.workspace || values.vault) && !existsSync(workspaceRoot)) {
      console.error(`Workspace not found: ${workspaceRoot}`);
      return 1;
    }
    const sub = rest[0] ?? 'run';
    const { vaultState, persisted } = loadWorkspaceRuntime(workspaceRoot);
    // H1: --fake runs ONLY the fake driver and NEVER touches real configured providers!
    const fakeDriver = new FakeDriver(
      Array.from({ length: 16 }, () => ({
        text: [
          '### Triage & Counter-Proposals',
          '- Red: Strike Section 3 residual knowledge carve-out and Section 5 asymmetric $5,000 liability cap; strike Section 4 24-month non-solicitation.',
          '- Section 8 & Section 9 redline: Raise cap to 12 months of Fees for Customer and Vendor, add Vendor third-party IP infringement indemnity.',
          '- Research (18 U.S.C. § 1836 / DTSA): Injunction, damages/royalty, up to 2x exemplary damages, and attorneys\' fees. No California cases are attached and require verification.',
          '- DPA draft: Notify within 48 hours of confirmation, cooperate on remediation, notice is not an admission of fault or liability.',
        ].join('\n'),
      })),
      { id: 'fake/default' },
    );
    const drivers = values.fake ? [fakeDriver] : [...persisted.drivers];
    const engine = new CounselEngine({
      workspaceRoot,
      drivers,
      defaultProviderId: values.fake ? 'fake/default' : persisted.defaultProviderId,
      connectors: persisted.connectors,
      workspaceLocality: vaultState.manifest.defaultLocality,
    });
    // Reads the Disengagement Ledger only for the time of one suite build.
    const withKernel = async <T>(build: (kernel: KernelStore) => Promise<T>): Promise<T> => {
      const kernel = KernelStore.forWorkspace(workspaceRoot, { sync: true });
      try {
        return await build(kernel);
      } finally {
        kernel.close();
      }
    };
    try {
      if (sub === 'generate') {
        let generatorDriver: ReturnType<typeof engine.router.get>;
        if (values['use-model']) {
          generatorDriver = engine.router.get(engine.router.getDefaultId() ?? '') ?? engine.router.list()[0];
          if (!generatorDriver) {
            console.error('--use-model requires at least one configured provider (or pass --fake).');
            return 1;
          }
        }
        const suite = await withKernel(kernel =>
          generateEvalSuite({
            workspace: engine.workspace,
            db: engine.db,
            workspaceLocality: engine.getWorkspaceLocality(),
            kernel,
            ...(generatorDriver ? { generatorDriver } : {}),
          }),
        );
        if (values.json) {
          console.log(JSON.stringify(suite, null, 2));
        } else {
          console.log(`Generated ${suite.cases.length} eval cases -> evals/suite.json`);
          for (const c of suite.cases) {
            console.log(`  - [${c.task}] ${c.title} (${c.sourceLabel}, ${c.checks.length} rubric checks)`);
          }
        }
        return 0;
      }

      if (sub === 'run') {
        let suite = loadEvalSuite(engine.workspace).suite;
        if (!suite) {
          suite = await withKernel(kernel =>
            generateEvalSuite({
              workspace: engine.workspace,
              db: engine.db,
              workspaceLocality: engine.getWorkspaceLocality(),
              kernel,
            }),
          );
        }
        const wantedIds = values.providers
          ? [...new Set(values.providers.split(',').map(s => s.trim()).filter(Boolean))]
          : null;
        const selectedDrivers = wantedIds
          ? wantedIds.map(id => {
              const d = engine.router.get(id);
              if (!d) throw new Error(`Unknown provider: ${id}`);
              return d;
            })
          : engine.router.list();
        if (selectedDrivers.length === 0) {
          console.error('No providers configured. Run with --fake or configure models in Counsel OS.');
          return 1;
        }
        const report = await withKernel(kernel =>
          runEvalSuite({
            suite,
            drivers: selectedDrivers,
            workspace: engine.workspace,
            db: engine.db,
            kernel,
            workspaceLocality: engine.getWorkspaceLocality(),
            // M8: --fake never overwrites evals/last-run.json or SQLite scoreboard
            persistReport: !values.fake,
            recordToScoreboard: false,
          }),
        );
        if (values.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(`Counsel OS Legal Benchmark (${report.completedSteps}/${report.totalSteps} test runs)`);
          for (const s of report.summaries) {
            const pct = s.overallScore !== null ? `${Math.round(s.overallScore * 100)}%` : 'n/a';
            const speed = s.medianMs !== null ? `${Math.round(s.medianMs)}ms` : 'n/a';
            const usage = typeof s.usageScore === 'number' ? ` · your work ${Math.round(s.usageScore * 100)}%` : '';
            const cost = s.totalCostUsd !== null ? `$${s.totalCostUsd.toFixed(4)}` : 'local/n/a';
            console.log(
              `  ${s.providerId} [${s.locality}] — ${pct}${usage} · ${speed} · ${cost} (${s.completedCases} completed, ${s.skippedPrivacyCases} skipped privacy, ${s.failedCases} failed)`,
            );
          }
        }
        // M8: non-zero exit when any attempted run failed and nothing succeeded
        const anyFailed = report.results.some(r => r.status === 'failed');
        const anyCompleted = report.results.some(r => r.status === 'completed');
        return anyFailed && !anyCompleted ? 1 : 0;
      }

      console.error(`Unknown eval subcommand: ${sub}. Use "generate" or "run".`);
      return 2;
    } finally {
      engine.close();
    }
  }

  if (cmd === 'run' || cmd === 'process') {
    if ((values.workspace || values.vault) && !existsSync(workspaceRoot)) {
      console.error(`Workspace not found: ${workspaceRoot}`);
      return 1;
    }
    const sub = cmd === 'run' ? 'run' : (rest[0] ?? 'list');
    const subArgs = cmd === 'run' ? rest : rest.slice(1);
    const { vaultState, vaultSecrets, persisted } = loadWorkspaceRuntime(workspaceRoot);
    const workspace = new WorkspaceStore(workspaceRoot);
    const db = StateDb.forWorkspace(workspace.root);
    const kernel = new KernelStore(workspace);
    try {
      kernel.syncFromWorkspace();
      kernel.ensureVaultActor(vaultState.manifest);
      const registries = createDefaultProcessRegistries();
      const providerRouter = new ProviderRouter(
        persisted.drivers,
        persisted.defaultProviderId &&
          persisted.drivers.some(d => d.id === persisted.defaultProviderId)
          ? persisted.defaultProviderId
          : undefined,
      );
      await refreshOllamaDriversLocality(providerRouter);
      const runner = new ProcessRunner({
        workspace,
        kernel,
        db,
        lawPacks: registries.lawPacks,
        partnerConnectors: registries.partnerConnectors,
        vaultManifest: vaultState.manifest,
        vaultSecrets,
        providerRouter,
      });

      if (sub === 'list') {
        const payload = {
          lawPacks: runner.lawPacks.listLawPacks(),
          processes: runner.lawPacks.listProcesses(),
          partnerConnectors: runner.partnerConnectors.listManifests(),
          runs: runner.listRuns({
            ...(values.matter ? { matterId: values.matter } : {}),
          }),
        };
        if (values.json) {
          console.log(JSON.stringify(payload, null, 2));
        } else {
          console.log(`Compiled Processes (${payload.processes.length}):`);
          for (const p of payload.processes) {
            console.log(`  - ${p.processId} (${p.lawPackId}@${p.lawPackVersion}) — ${p.name}`);
          }
          console.log(`Process Runs (${payload.runs.length}):`);
          for (const r of payload.runs) {
            console.log(`  - ${r.runId} [${r.status}] ${r.processId} (matter=${r.matterId})`);
          }
        }
        return 0;
      }

      if (sub === 'run') {
        const processId = subArgs[0]?.trim();
        if (!processId) {
          console.error('run requires a process id: counsel-os run <process> --vault <id> --matter <id>');
          return 2;
        }
        if (!values.matter) {
          console.error('run requires --matter <id>: counsel-os run <process> --vault <id> --matter <id>');
          return 2;
        }
        const view = await runner.run({
          processId,
          matterId: values.matter,
          ...(values['run-id'] ? { runId: values['run-id'] } : {}),
          ...(values.provider ? { providerId: values.provider } : {}),
          forceGate: values['force-gate'] === true,
        });
        if (values.json) {
          console.log(JSON.stringify(view, null, 2));
        } else {
          const m = view.run.matrix;
          console.log(
            `Process ${view.run.processId} [${view.run.status}] (run=${view.run.runId}, matter=${view.run.matterId})`,
          );
          console.log(
            `  Stages: ${view.run.completedStages.join(' -> ')} · Facts=${view.run.factIds.length} · Norms=${view.run.normIds.length} · Verifiers=${view.run.verifierOutcomes.length}`,
          );
          if (m) {
            console.log(
              `  Proof & Gap Matrix: ${m.summary.passed} passed, ${m.summary.failed} failed, ${m.summary.warned} warned (receipt=${m.matrixReceiptHash.slice(0, 12)})`,
            );
          }
          if (view.run.status === 'awaiting_approval') {
            console.log(
              `  Paused at L2 Actor approval gate (reason=${view.run.gate?.reason ?? 'policy'}). Decide with: counsel-os process approve ${view.run.runId} --decision approve|edit|reject`,
            );
          }
        }
        return 0;
      }

      if (sub === 'status') {
        const runId = subArgs[0]?.trim() || values['run-id']?.trim();
        if (!runId) {
          const runs = runner.listRuns({
            ...(values.matter ? { matterId: values.matter } : {}),
          });
          if (values.json) {
            console.log(JSON.stringify({ runs }, null, 2));
          } else {
            for (const r of runs) {
              console.log(`${r.runId} [${r.status}] ${r.processId} (matter=${r.matterId})`);
            }
          }
          return 0;
        }
        const view = runner.getRunStatus(runId, values.matter);
        if (!view) {
          console.error(`Process run not found: ${runId}`);
          return 1;
        }
        if (values.json) {
          console.log(JSON.stringify(view, null, 2));
        } else {
          console.log(
            `Run ${view.run.runId}: ${view.run.processId} [${view.run.status}] (matter=${view.run.matterId}, events=${view.events.length})`,
          );
          console.log(`  Completed stages: ${view.run.completedStages.join(', ') || 'none'}`);
          if (view.run.gate) {
            console.log(
              `  Gate: status=${view.run.gate.status} autonomy=${view.run.gate.vaultAutonomyCeiling} verifierPolicyPassed=${view.run.gate.verifierPolicyPassed}`,
            );
          }
        }
        return 0;
      }

      if (sub === 'approve') {
        const runId = subArgs[0]?.trim() || values['run-id']?.trim();
        const decisionRaw = values.decision?.trim();
        if (!runId) {
          console.error('process approve requires <runId>: counsel-os process approve <runId> --decision approve|edit|reject');
          return 2;
        }
        if (decisionRaw !== 'approve' && decisionRaw !== 'edit' && decisionRaw !== 'reject') {
          console.error('process approve requires --decision approve|edit|reject');
          return 2;
        }
        let editedContent = values['edited-content'];
        if (values['edited-file']) {
          if (!existsSync(values['edited-file'])) {
            console.error(`Edited file not found: ${values['edited-file']}`);
            return 1;
          }
          editedContent = readFileSync(values['edited-file'], 'utf8');
        }
        const disengagementCategory = values.category
          ? DisengagementCategory.parse(values.category)
          : undefined;
        const actor = values['actor-name']
          ? {
              name: values['actor-name'].trim(),
              ...(values['actor-role'] ? { capacity: values['actor-role'].trim() } : {}),
            }
          : undefined;
        const result = runner.approveGate({
          runId,
          ...(values.matter ? { matterId: values.matter } : {}),
          decision: decisionRaw,
          ...(values.act ? { actId: values.act } : {}),
          ...(editedContent !== undefined ? { editedContent } : {}),
          ...(disengagementCategory ? { disengagementCategory } : {}),
          ...(values.rationale ? { rationale: values.rationale } : {}),
          ...(values['acknowledge-drift'] ? { acknowledgeDrift: true } : {}),
          ...(actor ? { actor } : {}),
        });
        if (values.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `Gate decided for ${result.run.runId}: ${result.outcome} by ${result.actor.name} (${result.actor.id}) -> status=${result.run.status}`,
          );
          console.log(
            `  Judgments recorded: ${result.judgments.map(j => j.id).join(', ')} · Executed acts: ${result.executedActs.length} · Rejected acts: ${result.rejectedActs.length}`,
          );
        }
        return 0;
      }

      if (sub === 'decide') {
        const runId = subArgs[0]?.trim() || values['run-id']?.trim();
        const decision = values.decision?.trim();
        const targetId = values.finding ?? values.clock;
        if (!runId || !targetId || (values.finding && values.clock)) {
          console.error(
            'process decide requires <runId> and one of --finding <id> or --clock <id>, with --decision approve|edit|reject',
          );
          return 2;
        }
        if (decision !== 'approve' && decision !== 'edit' && decision !== 'reject') {
          console.error('process decide requires --decision approve|edit|reject');
          return 2;
        }
        const result = runner.decideItem({
          runId,
          ...(values.matter ? { matterId: values.matter } : {}),
          targetKind: values.finding ? 'finding' : 'clock',
          targetId,
          decision,
          ...(values['edited-content'] ? { editedSummary: values['edited-content'] } : {}),
          ...(values['corrected-date'] ? { correctedDeadline: values['corrected-date'] } : {}),
          ...(values.category ? { disengagementCategory: DisengagementCategory.parse(values.category) } : {}),
          ...(values.rationale ? { rationale: values.rationale } : {}),
          ...(values['acknowledge-drift'] ? { acknowledgeDrift: true } : {}),
          ...(values['actor-name'] ? { actor: { name: values['actor-name'].trim() } } : {}),
        });
        if (values.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `Recorded ${result.decision.outcome} on ${result.decision.targetKind} ${targetId} (judgment=${result.judgment.id})${result.clock ? ` -> deadline=${result.clock.computedDeadline}, dateConfirmed=${result.clock.metadata?.['dateConfirmed'] === true}` : ''}`,
          );
        }
        return 0;
      }

      console.error(`Unknown process subcommand: ${sub}. Use "list", "run", "status", "approve", or "decide".`);
      return 2;
    } finally {
      kernel.close();
      db.close();
    }
  }

  if (cmd === 'docket') {
    if ((values.workspace || values.vault) && !existsSync(workspaceRoot)) {
      console.error(`Workspace not found: ${workspaceRoot}`);
      return 1;
    }
    const days = values.days ? parsePositiveInt(values.days, 'days') : 60;
    const { manifest } = loadVaultManifest(workspaceRoot);
    const engine = new CounselEngine({ workspaceRoot, workspaceLocality: manifest.defaultLocality });
    try {
      const report = engine.docket(days);
      if (values.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`Docket as of ${report.asOf} (${report.windowDays}-day window)`);
        const printGroup = (label: string, items: typeof report.overdue) => {
          console.log(`  ${label}: ${items.length}`);
          for (const item of items) {
            console.log(`    - [${item.date || 'invalid'}] ${item.matterId}: ${item.action}`);
          }
        };
        printGroup('Overdue', report.overdue);
        printGroup('Due soon', report.dueSoon);
        printGroup('Upcoming', report.upcoming);
        printGroup('Malformed', report.malformed);
      }
      return 0;
    } finally {
      engine.close();
    }
  }

  if (cmd === 'disengagements') {
    if ((values.workspace || values.vault) && !existsSync(workspaceRoot)) {
      console.error(`Workspace not found: ${workspaceRoot}`);
      return 1;
    }
    const days = values.days ? parsePositiveInt(values.days, 'days') : undefined;
    const kernel = KernelStore.forWorkspace(workspaceRoot, { sync: true });
    try {
      const summary = kernel.disengagementRate(values.task, {
        ...(values.matter ? { matterId: values.matter } : {}),
        ...(days !== undefined ? { days } : {}),
      });
      const recent = kernel.listJudgments({
        ...(values.matter ? { matterId: values.matter } : {}),
        ...(values.task ? { taskClass: values.task } : {}),
        ...(days !== undefined ? { days } : {}),
        limit: 10,
      });
      const malformedFiles = kernel.getMalformedFiles();
      if (values.json) {
        console.log(JSON.stringify({ summary, recent, malformedFiles }, null, 2));
      } else {
        const windowLabel =
          summary.window.days !== null ? `last ${summary.window.days} day(s)` : 'all time';
        const scopeLabel = values.matter ? ` · matter: ${values.matter}` : '';
        const verifierRateLabel =
          summary.verifierPassRate === null ? 'n/a' : `${(summary.verifierPassRate * 100).toFixed(1)}%`;
        console.log(
          `Disengagement Summary (taskClass: ${summary.taskClass} · window: ${windowLabel}${scopeLabel})`,
        );
        console.log(
          `  Total judgments: ${summary.totalJudgments} · Accepted as-is: ${summary.acceptedAsIs} · Edited: ${summary.edited} · Rejected: ${summary.rejected}`,
        );
        console.log(
          `  Disengagements: ${summary.disengagements} (${(summary.disengagementRate * 100).toFixed(1)}% · ${summary.per100Runs}/100 runs) · Verifier pass rate: ${verifierRateLabel}`,
        );
        console.log(
          `  Autonomy levels: L2=${summary.byAutonomyLevel.L2} · L3=${summary.byAutonomyLevel.L3}`,
        );
        if (summary.byTaskClass.length > 0) {
          console.log('  By task class:');
          for (const row of summary.byTaskClass) {
            console.log(
              `    - ${row.taskClass}: ${row.disengagements}/${row.totalJudgments} (${row.per100Runs}/100 runs; accepted=${row.acceptedAsIs}, edited=${row.edited}, rejected=${row.rejected})`,
            );
          }
        }
        const categories = Object.entries(summary.byCategory);
        if (categories.length > 0) {
          console.log('  By category:');
          for (const [cat, count] of categories) {
            console.log(`    - ${cat}: ${count}`);
          }
        }
        if (recent.length > 0) {
          console.log(`  Recent judgments (${recent.length}):`);
          for (const j of recent) {
            const catSuffix = j.disengagementCategory ? ` [${j.disengagementCategory}]` : '';
            console.log(
              `    - ${j.createdAt} · ${j.taskClass} · ${j.outcome}${catSuffix} · ${j.autonomyLevel} · actor=${j.decidedByActorId}`,
            );
          }
        }
      }
      if (malformedFiles.length > 0) {
        console.error(`Warning: ${malformedFiles.length} malformed kernel file(s) could not be read:`);
        for (const mf of malformedFiles) {
          console.error(`  - ${mf.path}: ${mf.error}`);
        }
        return 1;
      }
      return 0;
    } finally {
      kernel.close();
    }
  }

  if (cmd === 'mcp' && rest.length > 0) {
    return manageMcpApprovals(workspaceRoot, rest, {
      json: values.json === true,
      configHash: values['config-hash'],
      locality: values.locality,
      enterpriseApproved: values['enterprise-approved'] === true,
      mutating: values['read-only'] !== true,
    });
  }

  if (cmd === 'mcp') {
    const { vaultState, persisted } = loadWorkspaceRuntime(workspaceRoot);
    const engine = new CounselEngine({
      workspaceRoot,
      drivers: persisted.drivers,
      defaultProviderId: persisted.defaultProviderId,
      connectors: persisted.connectors,
      workspaceLocality: vaultState.manifest.defaultLocality,
    });
    await runMcpStdio(engine, {
      allowLocalMatters: values['allow-local-matters'] === true,
      readOnly: values['read-only'] === true,
      matterId: values.matter ?? null,
    });
    return 0;
  }

  if (cmd === 'serve') {
    const port = values.port !== undefined ? parsePort(values.port) : 7431;
    let token = process.env['COUNSEL_OS_DAEMON_TOKEN'];
    const watchParentStdin = values['stdin-token'] === true;
    if (watchParentStdin) {
      token = await readInitialTokenFromStdin();
    }
    const envWebDist = process.env['COUNSEL_OS_WEB_DIST'];
    const daemon = await startDaemon({
      workspaceRoot,
      port,
      writeStateFile: true,
      ...(token ? { token } : {}),
      ...(envWebDist ? { webDistDir: envWebDist } : {}),
      ...(values.fake ? { drivers: [new FakeDriver([{ text: 'Counsel OS daemon running in fake mode.' }])] } : {}),
    });
    console.log(`COUNSEL_DAEMON_READY ${JSON.stringify({ port: daemon.port, url: daemon.url, wsUrl: daemon.wsUrl })}`);
    console.log(`Counsel OS daemon ${DAEMON_VERSION} listening on ${daemon.url}`);
    console.log(`Workspace: ${daemon.engine.workspace.root} [vault: ${daemon.vault.id} (${daemon.vault.kind}, ${daemon.vault.defaultLocality})]`);
    await new Promise<void>(resolveStop => {
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        await daemon.stop();
        resolveStop();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      if (watchParentStdin) {
        // If parent desktop process crashes or is SIGKILLed, stdin reaches EOF -> stop cleanly with zero orphans (H4).
        process.stdin.resume();
        process.stdin.once('end', shutdown);
        process.stdin.once('close', shutdown);
      }
    });
    return 0;
  }

  if (cmd === 'ask') {
    const prompt = rest.join(' ').trim();
    if (!prompt) {
      console.error('ask requires a prompt.');
      return 2;
    }
    const { vaultState, vaultSecrets, effectiveEnv, persisted } = loadWorkspaceRuntime(workspaceRoot);
    const drivers = [...persisted.drivers];
    if (values.fake) {
      drivers.unshift(new FakeDriver([{ text: 'Fake CLI answer.' }]));
    } else if (values.provider && !drivers.some(d => d.id === values.provider)) {
      drivers.push(
        createDirectDriver(values.provider, {
          apiKey: readKey(vaultSecrets, values.provider) ?? undefined,
          env: effectiveEnv,
          isolated: vaultState.manifest.credentialScope === 'isolated',
        }),
      );
    }
    const engine = new CounselEngine({
      workspaceRoot,
      drivers,
      defaultProviderId: values.fake ? 'fake/default' : values.provider ?? persisted.defaultProviderId,
      connectors: persisted.connectors,
      workspaceLocality: vaultState.manifest.defaultLocality,
    });
    await refreshOllamaDriversLocality(engine.router);
    try {
      const thread = engine.createThread({
        title: prompt.slice(0, 60),
        ...(values.matter ? { matterId: values.matter } : {}),
      });
      let exitCode = 0;
      for await (const ev of engine.runTurn({ threadId: thread.id, message: prompt, providerId: values.provider })) {
        if (ev.type === 'text') process.stdout.write(ev.text);
        else if (ev.type === 'error') {
          console.error(`\nError: ${ev.message}`);
          exitCode = 1;
        }
      }
      process.stdout.write('\n');
      return exitCode;
    } finally {
      engine.close();
    }
  }

  if (cmd === 'docx') {
    const [sub, file, second] = rest;
    if (sub === 'rounds') {
      if (!values.ours || !values.theirs) {
        console.error('docx rounds requires --ours and --theirs');
        return 2;
      }
      const load = async (p: string) => openDocx(new Uint8Array(await Bun.file(p).arrayBuffer()));
      const data = diffRounds({
        ours: await load(values.ours),
        theirs: await load(values.theirs),
        base: values.base ? await load(values.base) : null,
        names: { ours: values.ours, theirs: values.theirs, base: values.base ?? null },
      });
      console.log(JSON.stringify(data, null, 2));
      return 0;
    }
    if (!file || !existsSync(file)) {
      console.error(`File not found: ${file ?? '(missing)'}`);
      return 1;
    }
    const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
    if (sub === 'read') {
      console.log(docxToMarkdown(openDocx(bytes), { changes: 'all', comments: true }).markdown);
      return 0;
    }
    if (sub === 'extract') {
      console.log(JSON.stringify(extractRedlines(openDocx(bytes), file), null, 2));
      return 0;
    }
    if (sub === 'check') {
      const fmt = detectFormat(file);
      const report = fmt === 'docx' ? checkDocx(openDocx(bytes), file) : checkText(new TextDecoder().decode(bytes), fmt, file);
      console.log(values.json ? JSON.stringify(report, null, 2) : renderReport(report));
      return 0;
    }
    if (sub === 'apply' && second) {
      if (!existsSync(second)) {
        console.error(`Edits file not found: ${second}`);
        return 1;
      }
      const rawJson: unknown = JSON.parse(await Bun.file(second).text());
      if (!Array.isArray(rawJson)) {
        console.error('Edits file must be a JSON array.');
        return 2;
      }
      const pkg = openDocx(bytes);
      const result = applyRedlines(pkg, rawJson, {
        track: values.track !== false,
        defaultAuthor: values.author ?? 'Counsel OS',
      });
      if (result.applied.length === 0) {
        console.error(`No edits applied (${result.skipped.length} skipped). Nothing written.`);
        return 2;
      }
      const out = values.out ?? nextFreeOutputPath(n => redlineOutputName(file, new Date(), n));
      if (sameResolvedPath(out, file) || sameResolvedPath(out, second)) {
        console.error('Refusing to overwrite an input file.');
        return 2;
      }
      writeFileSync(out, pkg.save(), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ output: out, applied: result.applied.length, skipped: result.skipped.length }, null, 2));
      return result.skipped.length > 0 ? 2 : 0;
    }
    if (sub === 'compare' && second) {
      if (!existsSync(second)) {
        console.error(`Revised file not found: ${second}`);
        return 1;
      }
      const pkg = openDocx(bytes);
      const rev = openDocx(new Uint8Array(await Bun.file(second).arrayBuffer()));
      const result = compareDocuments(pkg, rev, { author: values.author ?? 'Counsel OS' });
      const out = values.out ?? nextFreeOutputPath(n => compareOutputName(file, new Date(), n));
      if (sameResolvedPath(out, file) || sameResolvedPath(out, second)) {
        console.error('Refusing to overwrite an input file.');
        return 2;
      }
      writeFileSync(out, pkg.save(), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ output: out, paragraphs: result.paragraphs }, null, 2));
      return 0;
    }
    console.error(`Unknown docx subcommand: ${sub ?? ''}`);
    return 2;
  }

  console.error(`Unknown command: ${cmd}`);
  console.error(HELP_TEXT);
  return 2;
}

if (import.meta.main) {
  runCli(Bun.argv.slice(2))
    .then(code => process.exit(code))
    .catch(err => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
