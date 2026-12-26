import { posix } from 'node:path';

/**
 * Normalizes a workspace-relative path using forward slashes on every OS,
 * rejecting backslashes, absolute paths, and parent-directory escapes (`..`).
 */
export function normalizeWorkspacePath(path: string): string {
  if (path.includes('\\')) throw new Error('path outside workspace: backslashes are not allowed');
  let normalized = posix.normalize(path);
  if (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
    throw new Error('path outside workspace');
  }
  return normalized;
}
