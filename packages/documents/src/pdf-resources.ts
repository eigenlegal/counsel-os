import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type PdfResourceLookup = (key: string) => string | undefined;

let bundledLookup: PdfResourceLookup | null = null;

/** Registers a compiled/bundled lookup table for PDF.js cmaps & standard fonts. */
export function registerPdfResourceLookup(lookup: PdfResourceLookup | null): void {
  bundledLookup = lookup;
}

/** Creates a directory-backed lookup for staged `cmaps/` and `standard_fonts/` assets. */
export function createDirectoryPdfResourceLookup(resourcesDir: string): PdfResourceLookup {
  const root = resolve(resourcesDir);
  return (key: string) => {
    const candidate = join(root, key);
    return existsSync(candidate) ? candidate : undefined;
  };
}

/**
 * Discovers staged PDF.js resources (`cmaps/` + `standard_fonts/`) for compiled
 * standalone binaries and registers the lookup automatically.
 *
 * Resolution order:
 * 1. Explicit `COUNSEL_OS_PDF_RESOURCES_DIR` environment variable
 * 2. Sibling `../pdfjs-resources` relative to executable
 *    (packaged Electron `Contents/Resources/bin/counsel-os` -> `Contents/Resources/pdfjs-resources`
 *    or unpacked `dist/bin/counsel-os` -> `dist/pdfjs-resources`)
 * 3. Grandparent `../../pdfjs-resources` relative to executable
 *    (`dist/bin/<arch>/counsel-os` -> `dist/pdfjs-resources`)
 */
export function autoRegisterPdfResources(opts: { env?: NodeJS.ProcessEnv; execPath?: string } = {}): string | null {
  const env = opts.env ?? process.env;
  const execPath = opts.execPath ?? process.execPath;
  const candidates: string[] = [];
  const envDir = env['COUNSEL_OS_PDF_RESOURCES_DIR']?.trim();
  if (envDir) candidates.push(resolve(envDir));
  if (execPath) {
    const binDir = dirname(resolve(execPath));
    candidates.push(resolve(binDir, '..', 'pdfjs-resources'));
    candidates.push(resolve(binDir, '..', '..', 'pdfjs-resources'));
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'cmaps')) && existsSync(join(dir, 'standard_fonts'))) {
      registerPdfResourceLookup(createDirectoryPdfResourceLookup(dir));
      return dir;
    }
  }
  return null;
}

export function pdfResourceKey(kind: string, filename: string): string {
  const folder = kind === 'cMapUrl' ? 'cmaps' : kind === 'standardFontDataUrl' ? 'standard_fonts' : null;
  if (!folder || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(filename)) {
    throw new Error('Unsupported bundled font resource');
  }
  return `${folder}/${filename}`;
}

export async function readPdfResource(kind: string, filename: string): Promise<Uint8Array> {
  const key = pdfResourceKey(kind, filename);
  if (bundledLookup) {
    const path = bundledLookup(key);
    if (!path) throw new Error('Required PDF resource is missing from this build.');
    return new Uint8Array(await readFile(path));
  }
  const root = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
  return new Uint8Array(await readFile(join(root, key)));
}
