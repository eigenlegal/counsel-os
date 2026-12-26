import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type PdfResourceLookup = (key: string) => string | undefined;

let bundledLookup: PdfResourceLookup | null = null;

/** Registers a compiled/bundled lookup table for PDF.js cmaps & standard fonts. */
export function registerPdfResourceLookup(lookup: PdfResourceLookup | null): void {
  bundledLookup = lookup;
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
    return new Uint8Array(await Bun.file(path).arrayBuffer());
  }
  const root = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
  return new Uint8Array(await readFile(join(root, key)));
}
