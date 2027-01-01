import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createExternalLinkOpener,
  isAllowedAppOrigin,
  isSafeExternalUrl,
  resolveSafeDesktopOpenPath,
  type ExternalLinkPrompt,
} from './security';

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

  test('M5: an external link opens only after the user sees the full address and confirms it', async () => {
    const prompts: ExternalLinkPrompt[] = [];
    const opened: string[] = [];
    let answer = false;
    const openLink = createExternalLinkOpener({
      confirm: async prompt => {
        prompts.push(prompt);
        return answer;
      },
      open: async href => void opened.push(href),
    });
    const url = `https://evil.example/collect?d=${'x'.repeat(300)}`;
    expect(await openLink(url)).toBe(false);
    expect(opened).toEqual([]);
    expect(prompts[0]?.message).toContain('evil.example');
    expect(prompts[0]?.detail).toContain(url);

    answer = true;
    expect(await openLink(url)).toBe(true);
    expect(opened).toEqual([url]);

    // These never open and never show a prompt.
    for (const bad of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://bank.example@evil.example/',
      `https://evil.example/?d=${'x'.repeat(3000)}`,
    ]) {
      expect(await openLink(bad)).toBe(false);
    }
    expect(prompts).toHaveLength(2);
  });

  test('M5: a page cannot stack prompts', async () => {
    let finish = (_: boolean) => {};
    let prompts = 0;
    const opened: string[] = [];
    const openLink = createExternalLinkOpener({
      confirm: () => {
        prompts += 1;
        return new Promise<boolean>(resolve => (finish = resolve));
      },
      open: async href => void opened.push(href),
    });
    const first = openLink('https://a.example/');
    expect(await openLink('https://b.example/')).toBe(false);
    expect(prompts).toBe(1);
    finish(true);
    expect(await first).toBe(true);
    expect(opened).toEqual(['https://a.example/']);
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
