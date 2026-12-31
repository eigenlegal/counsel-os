import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const PKG_ROOT = resolve(dirname(import.meta.path), '..');
const SRC_DIR = join(PKG_ROOT, 'src');

const FORBIDDEN_PACKAGES = [
  'electron',
  'react',
  'react-dom',
  '@radix-ui',
  'lucide-react',
  'jsdom',
  'happy-dom',
  '@counsel-os/web',
  '@counsel-os/desktop',
];

const FORBIDDEN_IMPORT_PATTERNS = [
  /from\s+['"](?:electron|react|react-dom|jsdom|happy-dom|@radix-ui\/|lucide-react|@counsel-os\/(?:web|desktop))/,
  /require\(\s*['"](?:electron|react|react-dom|jsdom|happy-dom|@radix-ui\/|lucide-react)/,
  /import\(\s*['"](?:electron|react|react-dom|jsdom|happy-dom|@radix-ui\/|lucide-react)/,
  /apps\/(?:desktop|web)/,
];

const FORBIDDEN_DOM_GLOBALS = [
  /\b(?:globalThis\.)?window\.(?:document|location|navigator|localStorage|sessionStorage|addEventListener|alert|confirm|prompt|open)\b/,
  /\b(?:globalThis\.)?document\.(?:querySelector|getElementById|createElement|body|head|cookie|title)\b/,
  /\bHTMLElement\b/,
  /\bSVGElement\b/,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bnavigator\.userAgent\b/,
];

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(abs));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(abs);
  }
  return out;
}

describe('@counsel-os/processes strictly headless boundary', () => {
  test('package.json contains ZERO Electron, React, or DOM/UI dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
      name: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe('@counsel-os/processes');
    const allDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ];
    for (const dep of allDeps) {
      for (const forbidden of FORBIDDEN_PACKAGES) {
        expect(dep === forbidden || dep.startsWith(`${forbidden}/`)).toBe(false);
      }
    }
  });

  test('tsconfig.json excludes DOM lib', () => {
    const tsconfig = JSON.parse(readFileSync(join(PKG_ROOT, 'tsconfig.json'), 'utf8')) as {
      compilerOptions?: { lib?: string[] };
    };
    const libs = (tsconfig.compilerOptions?.lib ?? []).map(l => l.toLowerCase());
    expect(libs.length).toBeGreaterThan(0);
    expect(libs.some(l => l.includes('dom'))).toBe(false);
  });

  test('all processes source files contain ZERO Electron, React, or DOM imports/globals', () => {
    const files = collectTsFiles(SRC_DIR);
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const pat of FORBIDDEN_IMPORT_PATTERNS) {
        expect(pat.test(text)).toBe(false);
      }
      for (const pat of FORBIDDEN_DOM_GLOBALS) {
        expect(pat.test(text)).toBe(false);
      }
    }
  });
});
