#!/usr/bin/env bun
/**
 * Copies `pdfjs-dist/{cmaps,standard_fonts}` into `apps/desktop/dist/pdfjs-resources/`
 * so compiled standalone daemon binaries and packaged Electron apps can extract PDFs
 * with CJK/custom CMaps and standard fonts without `node_modules` present.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const desktopDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(desktopDir, '../..');
const outDir = join(desktopDir, 'dist', 'pdfjs-resources');

const req = createRequire(import.meta.url);
const pdfjsPkgPath = req.resolve('pdfjs-dist/package.json', {
  paths: [join(repoRoot, 'packages', 'documents'), repoRoot, desktopDir],
});
const pdfjsRoot = dirname(pdfjsPkgPath);
const cmapsSrc = join(pdfjsRoot, 'cmaps');
const fontsSrc = join(pdfjsRoot, 'standard_fonts');

if (!existsSync(cmapsSrc) || !existsSync(fontsSrc)) {
  throw new Error(`pdfjs-dist resources not found under ${pdfjsRoot}`);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
cpSync(cmapsSrc, join(outDir, 'cmaps'), { recursive: true });
cpSync(fontsSrc, join(outDir, 'standard_fonts'), { recursive: true });

console.log(`Staged PDF.js resources -> ${outDir}`);
