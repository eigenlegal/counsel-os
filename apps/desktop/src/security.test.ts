import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAllowedAppOrigin, isSafeExternalUrl, resolveSafeDesktopOpenPath } from './security';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-desktop-'));
  mkdirSync(join(root, 'matters', 'acme'), { recursive: true });
  mkdirSync(join(root, '.counsel'), { recursive: true });
  writeFileSync(join(root, 'matters', 'acme', 'redline.docx'), 'docx');
  writeFileSync(join(root, 'matters', 'acme', 'evil.command'), '#!/bin/sh\nid\n');
  writeFileSync(join(root, '.counsel', 'state.db'), 'db');
  writeFileSync(join(root, '.counsel', 'secret.txt'), 'secret');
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

  test('H3: origin guard rejects userinfo prefix bypasses and foreign ports/hosts', () => {
    const allowed = 'http://127.0.0.1:17451';
    expect(isAllowedAppOrigin('http://127.0.0.1:17451/', allowed)).toBe(true);
    expect(isAllowedAppOrigin('http://127.0.0.1:17451/matters/acme', allowed)).toBe(true);
    // Userinfo bypass that fooled startsWith(conn.url)
    expect(isAllowedAppOrigin('http://127.0.0.1:17451@attacker.test/', allowed)).toBe(false);
    expect(isAllowedAppOrigin('http://127.0.0.1:17451.attacker.test/', allowed)).toBe(false);
    expect(isAllowedAppOrigin('http://127.0.0.1:5173/', allowed)).toBe(false);
    expect(isAllowedAppOrigin('http://127.0.0.1:5173/', allowed, 'http://127.0.0.1:5173')).toBe(true);
  });

  test('M3: restricts shell.openPath to safe document extensions and blocks directory symlinks to .counsel', () => {
    expect(resolveSafeDesktopOpenPath(root, 'matters/acme/redline.docx')).toContain('redline.docx');
    expect(() => resolveSafeDesktopOpenPath(root, '.counsel/state.db')).toThrow();
    expect(() => resolveSafeDesktopOpenPath(root, '../etc/passwd')).toThrow();
    // Blocks executable scripts like .command
    expect(() => resolveSafeDesktopOpenPath(root, 'matters/acme/evil.command')).toThrow('Refusing to open file type');

    // Blocks file symlink escape
    symlinkSync('/etc/hosts', join(root, 'matters', 'acme', 'escape.docx'));
    expect(() => resolveSafeDesktopOpenPath(root, 'matters/acme/escape.docx')).toThrow('symlink');

    // Blocks directory symlink pointing into .counsel
    symlinkSync(join(root, '.counsel'), join(root, 'matters', 'acme', 'linked'));
    expect(() => resolveSafeDesktopOpenPath(root, 'matters/acme/linked/secret.txt')).toThrow('symlink');
  });
});
