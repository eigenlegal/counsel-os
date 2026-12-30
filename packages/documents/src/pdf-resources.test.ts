import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autoRegisterPdfResources,
  pdfResourceKey,
  readPdfResource,
  registerPdfResourceLookup,
} from './pdf-resources';

const tempDirs: string[] = [];

afterEach(() => {
  registerPdfResourceLookup(null);
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('pdf-resources', () => {
  test('pdfResourceKey validates kind and rejects path traversal', () => {
    expect(pdfResourceKey('cMapUrl', '78-EUC-H.bcmap')).toBe('cmaps/78-EUC-H.bcmap');
    expect(pdfResourceKey('standardFontDataUrl', 'FoxitFixed.pfb')).toBe('standard_fonts/FoxitFixed.pfb');
    expect(() => pdfResourceKey('cMapUrl', '../secret.txt')).toThrow('Unsupported bundled font resource');
    expect(() => pdfResourceKey('other', 'file.bcmap')).toThrow('Unsupported bundled font resource');
  });

  test('autoRegisterPdfResources loads cmaps and standard_fonts via COUNSEL_OS_PDF_RESOURCES_DIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counsel-pdf-res-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'cmaps'), { recursive: true });
    mkdirSync(join(dir, 'standard_fonts'), { recursive: true });
    writeFileSync(join(dir, 'cmaps', 'Test-CMap.bcmap'), new Uint8Array([1, 2, 3, 4]));
    writeFileSync(join(dir, 'standard_fonts', 'TestFont.pfb'), new Uint8Array([5, 6, 7]));

    const found = autoRegisterPdfResources({
      env: { COUNSEL_OS_PDF_RESOURCES_DIR: dir },
      execPath: '/nonexistent/bin/counsel-os',
    });
    expect(found).toBe(dir);

    const cmap = await readPdfResource('cMapUrl', 'Test-CMap.bcmap');
    expect(Array.from(cmap)).toEqual([1, 2, 3, 4]);

    const font = await readPdfResource('standardFontDataUrl', 'TestFont.pfb');
    expect(Array.from(font)).toEqual([5, 6, 7]);

    await expect(readPdfResource('cMapUrl', 'Missing.bcmap')).rejects.toThrow(
      'Required PDF resource is missing from this build.',
    );
  });

  test('autoRegisterPdfResources discovers sibling ../pdfjs-resources relative to packaged binary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'counsel-pdf-packaged-'));
    tempDirs.push(root);
    const binDir = join(root, 'Contents', 'Resources', 'bin');
    const resDir = join(root, 'Contents', 'Resources', 'pdfjs-resources');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(resDir, 'cmaps'), { recursive: true });
    mkdirSync(join(resDir, 'standard_fonts'), { recursive: true });
    writeFileSync(join(resDir, 'cmaps', 'Sibling.bcmap'), new Uint8Array([9, 8]));

    const found = autoRegisterPdfResources({
      env: {},
      execPath: join(binDir, 'counsel-os'),
    });
    expect(found).toBe(resDir);
    expect(Array.from(await readPdfResource('cMapUrl', 'Sibling.bcmap'))).toEqual([9, 8]);
  });
});
