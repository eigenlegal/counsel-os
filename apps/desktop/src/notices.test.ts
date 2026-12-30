import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('THIRD-PARTY-NOTICES redistribution completeness', () => {
  test('checked-in THIRD-PARTY-NOTICES.txt matches the exact bundled build graph and contains full verbatim license texts', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const scriptPath = resolve(repoRoot, 'apps/desktop/scripts/generate-notices.ts');
    const noticesPath = resolve(repoRoot, 'apps/desktop/notices/THIRD-PARTY-NOTICES.txt');

    // Run generator drift check in a child Bun process (avoids Bun.build in-process resolver side effects under `bun test`).
    const check = spawnSync(process.execPath, [scriptPath, '--check'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(check.status).toBe(0);
    expect(check.stdout).toContain('Third-party notices verified:');

    const checkedIn = readFileSync(noticesPath, 'utf8');

    // Direct & transitive npm copyright notices
    expect(checkedIn).toMatch(/Copyright.*Meta Platforms/i);
    expect(checkedIn).toMatch(/Copyright.*Colin McDonnell/i);
    expect(checkedIn).toMatch(/Copyright.*Arjun Barrett/i);
    expect(checkedIn).toMatch(/Copyright.*Ivan Nikulin/i);
    expect(checkedIn).toMatch(/Copyright.*Lucide|Cole Bemis/i);
    expect(checkedIn).toContain('@modelcontextprotocol/sdk@');
    expect(checkedIn).toContain('@ai-sdk/provider-utils@');

    // Full BSD liability disclaimers (not truncated at "ARE DISCLAIMED.")
    expect(checkedIn).toContain('IN NO EVENT SHALL THE COPYRIGHT');

    // Full verbatim Apache-2.0, GNU LGPL-2.0, and GNU LGPL-2.1 license texts
    expect(checkedIn).toMatch(/Apache License[\s\S]*Version 2\.0, January 2004[\s\S]*END OF TERMS AND CONDITIONS/);
    expect(checkedIn).toMatch(/GNU LIBRARY GENERAL PUBLIC LICENSE[\s\S]*Version 2, June 1991/);
    expect(checkedIn).toMatch(/GNU LESSER GENERAL PUBLIC LICENSE[\s\S]*Version 2\.1, February 1999/);

    // Bun dual-license permissive elections & pdfjs-dist font/CMap notices
    expect(checkedIn).toContain('BSD-3-Clause elected (over GPLv2)');
    expect(checkedIn).toContain('MIT License elected (over Perl)');
    expect(checkedIn).toContain('--- cmaps/LICENSE ---');
    expect(checkedIn).toContain('--- standard_fonts/LICENSE_FOXIT ---');
    expect(checkedIn).toContain('--- standard_fonts/LICENSE_LIBERATION ---');

    // Bun 1.3.14 embedded JavaScript polyfills (Section 2E) — every direct entry
    // in Bun's LICENSE.md Polyfills table plus react-refresh & transitive fallbacks.
    const polyfillStart = checkedIn.indexOf('2E. Embedded JavaScript Polyfills & React Refresh Verbatim Notices (Bun 1.3.14)');
    const polyfillEnd = checkedIn.indexOf('2F. Full Verbatim Texts of LGPL-2.0, LGPL-2.1, and Apache-2.0');
    expect(polyfillStart).toBeGreaterThan(-1);
    expect(polyfillEnd).toBeGreaterThan(polyfillStart);
    const polyfillSection = checkedIn.slice(polyfillStart, polyfillEnd);

    const bunTablePolyfills = [
      'assert',
      'browserify-zlib',
      'buffer',
      'constants-browserify',
      'crypto-browserify',
      'domain-browser',
      'events',
      'https-browserify',
      'os-browserify',
      'path-browserify',
      'process',
      'punycode',
      'querystring-es3',
      'stream-browserify',
      'stream-http',
      'string_decoder',
      'timers-browserify',
      'tty-browserify',
      'url',
      'util',
      'vm-browserify',
    ];
    for (const pkg of bunTablePolyfills) {
      expect(polyfillSection).toMatch(new RegExp(`^>>> ${pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:@|\\s)`, 'm'));
    }

    for (const extraPkg of [
      'console-browserify',
      'readable-stream',
      'react-refresh',
      'elliptic',
      'bn.js',
      'hash.js',
      'pako',
      'qs',
      'ieee754',
      'base64-js',
    ]) {
      expect(polyfillSection).toMatch(new RegExp(`^>>> ${extraPkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@`, 'm'));
    }

    // Key embedded polyfill copyright / author attributions
    for (const author of [
      'Dominic Tarr',
      'Devon Govett',
      'James Halliday',
      'Fedor Indutny',
      'John Hiesey',
      'Roman Shtylman',
      'Joyent',
      'Gozalishvili',
      'Mathias Bynens',
      'Jean-loup Gailly',
      'Bevry Pty Ltd',
    ]) {
      expect(polyfillSection).toContain(author);
    }

    // Build-tool esbuild platform binaries must not be listed in embedded polyfills
    expect(polyfillSection).not.toContain('@esbuild/');

    // External non-bundled tools and personal paths must not appear
    expect(checkedIn).not.toMatch(/^\s+-\s+playwright@/m);
    expect(checkedIn).not.toContain('/Users/');
  });
});
