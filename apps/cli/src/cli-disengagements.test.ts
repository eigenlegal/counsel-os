import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KernelStore } from '@counsel-os/kernel';
import { runCli } from './index';

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    stdout += `${args.map(String).join(' ')}\n`;
  };
  console.error = (...args: unknown[]) => {
    stderr += `${args.map(String).join(' ')}\n`;
  };
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe('CLI counsel-os disengagements', () => {
  let root: string;
  let home: string;
  const origHome = process.env['COUNSEL_OS_HOME'];
  const origSecrets = process.env['COUNSEL_OS_SECRETS'];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-cli-disengagements-'));
    home = mkdtempSync(join(tmpdir(), 'counsel-v2-cli-disengagements-home-'));
    process.env['COUNSEL_OS_HOME'] = home;
    process.env['COUNSEL_OS_SECRETS'] = 'file';
    const kernel = KernelStore.forWorkspace(root);
    try {
      kernel.recordJudgment({
        id: 'j-1',
        proposalId: 'prop-1',
        matterId: 'acme',
        taskClass: 'redline',
        verifierResults: [{ verifier: 'restraint', passed: true, severity: 'info' }],
        decidedByActorId: 'actor:gc',
        autonomyLevel: 'L2',
        outcome: 'accepted_as_is',
        createdAt: new Date().toISOString(),
      });
      kernel.recordJudgment({
        id: 'j-2',
        proposalId: 'prop-2',
        matterId: 'acme',
        taskClass: 'redline',
        verifierResults: [{ verifier: 'restraint', passed: false, severity: 'warning' }],
        decidedByActorId: 'actor:gc',
        autonomyLevel: 'L2',
        outcome: 'edited',
        disengagementCategory: 'over_redlining',
        diffSummary: 'Trimmed 2 edits',
        createdAt: new Date().toISOString(),
      });
      kernel.recordJudgment({
        id: 'j-3',
        proposalId: 'prop-3',
        taskClass: 'review_slip',
        verifierResults: [{ verifier: 'approval_gate', passed: true, severity: 'info' }],
        decidedByActorId: 'actor:gc',
        autonomyLevel: 'L2',
        outcome: 'rejected',
        disengagementCategory: 'commercial_posture',
        createdAt: new Date().toISOString(),
      });
    } finally {
      kernel.close();
    }
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env['COUNSEL_OS_HOME'];
    else process.env['COUNSEL_OS_HOME'] = origHome;
    if (origSecrets === undefined) delete process.env['COUNSEL_OS_SECRETS'];
    else process.env['COUNSEL_OS_SECRETS'] = origSecrets;
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  test('outputs deterministic JSON summary and supports --task, --matter, and --days filters', async () => {
    const res = await captureCli(['disengagements', '--workspace', root, '--json']);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      summary: { totalJudgments: number; disengagements: number; per100Runs: number };
      recent: Array<{ id: string }>;
    };
    expect(parsed.summary.totalJudgments).toBe(3);
    expect(parsed.summary.disengagements).toBe(2);
    expect(parsed.summary.per100Runs).toBeCloseTo(66.67, 1);
    expect(parsed.recent).toHaveLength(3);

    const filtered = await captureCli([
      'disengagements',
      '--workspace',
      root,
      '--task',
      'redline',
      '--matter',
      'acme',
      '--days',
      '30',
      '--json',
    ]);
    expect(filtered.code).toBe(0);
    const parsedFiltered = JSON.parse(filtered.stdout) as {
      summary: { taskClass: string; totalJudgments: number; disengagements: number; per100Runs: number };
    };
    expect(parsedFiltered.summary.taskClass).toBe('redline');
    expect(parsedFiltered.summary.totalJudgments).toBe(2);
    expect(parsedFiltered.summary.disengagements).toBe(1);
    expect(parsedFiltered.summary.per100Runs).toBe(50);
  });

  test('prints human-readable summary table cleanly', async () => {
    const res = await captureCli(['disengagements', '--workspace', root]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Disengagement Summary');
    expect(res.stdout).toContain('Total judgments: 3');
    expect(res.stdout).toContain('over_redlining: 1');
    expect(res.stdout).toContain('redline:');
  });

  test('warns on stderr, exits non-zero, surfaces malformedFiles, and prints n/a for zero verifier checks on corrupt ledger', async () => {
    const corruptRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-cli-corrupt-'));
    try {
      mkdirSync(join(corruptRoot, 'kernel'), { recursive: true });
      writeFileSync(join(corruptRoot, 'kernel/judgments.json'), '{ bad json');

      const textRes = await captureCli(['disengagements', '--workspace', corruptRoot]);
      expect(textRes.code).toBe(1);
      expect(textRes.stderr).toContain('malformed kernel file');
      expect(textRes.stderr).toContain('kernel/judgments.json');
      expect(textRes.stdout).toContain('Verifier pass rate: n/a');
      expect(textRes.stdout).not.toContain('Verifier pass rate: 100.0%');

      const jsonRes = await captureCli(['disengagements', '--workspace', corruptRoot, '--json']);
      expect(jsonRes.code).toBe(1);
      expect(jsonRes.stderr).toContain('kernel/judgments.json');
      const parsed = JSON.parse(jsonRes.stdout) as {
        summary: { totalJudgments: number; verifierPassRate: number | null };
        malformedFiles: Array<{ path: string; error: string }>;
      };
      expect(parsed.summary.totalJudgments).toBe(0);
      expect(parsed.summary.verifierPassRate).toBeNull();
      expect(parsed.malformedFiles).toHaveLength(1);
      expect(parsed.malformedFiles[0]!.path).toBe('kernel/judgments.json');
    } finally {
      rmSync(corruptRoot, { recursive: true, force: true });
    }
  });
});
