import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './index';

describe('@counsel-os/cli', () => {
  test('runs version, docket, and fake ask end-to-end through the unified engine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counsel-v2-cli-'));
    try {
      expect(await runCli(['version'])).toBe(0);
      expect(await runCli(['docket', '--workspace', dir, '--json'])).toBe(0);
      expect(await runCli(['ask', '--workspace', dir, '--fake', 'Summarize this NDA'])).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
