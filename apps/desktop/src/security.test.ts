import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSafeExternalUrl, resolveSafeDesktopOpenPath } from './security';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-desktop-'));
  mkdirSync(join(root, 'matters', 'acme'), { recursive: true });
  mkdirSync(join(root, '.counsel'), { recursive: true });
  writeFileSync(join(root, 'matters', 'acme', 'redline.docx'), 'docx');
  writeFileSync(join(root, '.counsel', 'state.db'), 'db');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/desktop security', () => {
  test('only allows http(s) URLs for shell.openExternal', () => {
    expect(isSafeExternalUrl('https://www.ecfr.gov/on/2026-01-01')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
  });

  test('restricts shell.openPath strictly to real files inside workspace', () => {
    expect(resolveSafeDesktopOpenPath(root, 'matters/acme/redline.docx')).toContain('redline.docx');
    expect(() => resolveSafeDesktopOpenPath(root, '.counsel/state.db')).toThrow();
    expect(() => resolveSafeDesktopOpenPath(root, '../etc/passwd')).toThrow();

    const link = join(root, 'matters', 'acme', 'escape.docx');
    symlinkSync('/etc/hosts', link);
    expect(() => resolveSafeDesktopOpenPath(root, 'matters/acme/escape.docx')).toThrow('symlink');
  });
});
