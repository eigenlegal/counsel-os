import { unzipSync, zipSync } from 'fflate';

/** Creates a deterministic deflated ZIP archive from UTF-8 paths -> bytes. */
export function createZipArchive(entries: Record<string, Uint8Array>): Uint8Array {
  const ordered: Record<string, Uint8Array> = {};
  for (const key of Object.keys(entries).sort()) {
    ordered[key] = entries[key]!;
  }
  return zipSync(ordered, { level: 6 });
}

/** Extracts a ZIP archive into a map of archive paths -> raw bytes. */
export function readZipArchive(bytes: Uint8Array): Record<string, Uint8Array> {
  return unzipSync(bytes);
}
