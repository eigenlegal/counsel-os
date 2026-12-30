#!/usr/bin/env bun
/**
 * Generates Counsel OS desktop icons (`build/icon.icns`, `build/icon.ico`, `build/icon.png`)
 * from the vector source `native/BuildIcon.swift`.
 *
 * Run on macOS whenever updating the brand mark:
 *   bun run --cwd apps/desktop build:icons
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Encodes a list of PNG buffers (dimensions 16..256) into a standard Windows `.ico` file. */
export function buildIcoFromPngs(entries: Array<{ size: number; png: Uint8Array }>): Uint8Array {
  const headerSize = 6;
  const dirEntrySize = 16;
  const dataOffsetStart = headerSize + entries.length * dirEntrySize;
  const totalBytes = dataOffsetStart + entries.reduce((sum, e) => sum + e.png.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // ICONDIR header: reserved=0, type=1 (ICO), count=entries.length
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, entries.length, true);

  let offset = dataOffsetStart;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const base = headerSize + i * dirEntrySize;
    // 0 encodes 256px in the ICO spec
    const dim = entry.size >= 256 ? 0 : entry.size;
    out[base] = dim;
    out[base + 1] = dim;
    out[base + 2] = 0; // color palette
    out[base + 3] = 0; // reserved
    view.setUint16(base + 4, 1, true); // color planes
    view.setUint16(base + 6, 32, true); // bits per pixel
    view.setUint32(base + 8, entry.png.byteLength, true);
    view.setUint32(base + 12, offset, true);
    out.set(entry.png, offset);
    offset += entry.png.byteLength;
  }

  return out;
}

if (import.meta.main) {
  if (process.platform !== 'darwin') {
    console.error('build-icons.ts requires macOS (swiftc + iconutil). Pre-built icons are checked into apps/desktop/build/.');
    process.exit(1);
  }

  const desktopDir = resolve(import.meta.dirname, '..');
  const buildDir = join(desktopDir, 'build');
  const swiftSource = join(desktopDir, 'native', 'BuildIcon.swift');
  const tmp = mkdtempSync(join(tmpdir(), 'counsel-icons-'));

  try {
    const helperBin = join(tmp, 'BuildIcon');
    const compile = Bun.spawnSync(['swiftc', '-O', '-parse-as-library', swiftSource, '-o', helperBin], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (compile.exitCode !== 0) {
      throw new Error(`swiftc failed:\n${compile.stderr.toString()}`);
    }

    const iconsetDir = join(tmp, 'CounselOS.iconset');
    const render = Bun.spawnSync([helperBin, iconsetDir], { stdout: 'pipe', stderr: 'pipe' });
    if (render.exitCode !== 0) {
      throw new Error(`BuildIcon failed:\n${render.stderr.toString()}`);
    }

    mkdirSync(buildDir, { recursive: true });

    // Read Windows ICO sizes before removing the extra 48x48 helper file from the iconset
    const icoSpecs: Array<{ file: string; size: number }> = [
      { file: 'icon_16x16.png', size: 16 },
      { file: 'icon_32x32.png', size: 32 },
      { file: 'win_48x48.png', size: 48 },
      { file: 'icon_32x32@2x.png', size: 64 },
      { file: 'icon_128x128.png', size: 128 },
      { file: 'icon_128x128@2x.png', size: 256 },
    ];
    const icoBytes = buildIcoFromPngs(
      icoSpecs.map(s => ({ size: s.size, png: new Uint8Array(readFileSync(join(iconsetDir, s.file))) })),
    );
    writeFileSync(join(buildDir, 'icon.ico'), icoBytes);

    // Copy 1024x1024 PNG as canonical icon.png
    copyFileSync(join(iconsetDir, 'icon_512x512@2x.png'), join(buildDir, 'icon.png'));

    // Remove extra non-iconset file before invoking iconutil
    rmSync(join(iconsetDir, 'win_48x48.png'), { force: true });

    const icnsOut = join(buildDir, 'icon.icns');
    const iconutil = Bun.spawnSync(['iconutil', '-c', 'icns', iconsetDir, '-o', icnsOut], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (iconutil.exitCode !== 0) {
      throw new Error(`iconutil failed:\n${iconutil.stderr.toString()}`);
    }

    console.log(`Generated:\n  ${icnsOut}\n  ${join(buildDir, 'icon.ico')}\n  ${join(buildDir, 'icon.png')}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
