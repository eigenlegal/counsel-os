import { readBoundedResponse } from '../authority/courtlistener';
import type { OAuthProviderConfig } from './oauth';

const MAX_CLOUD_FILE_BYTES = 25_000_000;
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export interface CloudDriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: number;
}

export function googleDriveOAuthConfig(clientId: string): OAuthProviderConfig {
  return {
    id: 'google_drive',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId,
    scopes: ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive.readonly'],
  };
}

export async function listDriveFiles(
  accessToken: string,
  opts: { query?: string; limit?: number; transport?: typeof fetch; signal?: AbortSignal } = {},
): Promise<CloudDriveFile[]> {
  const transport = opts.transport ?? fetch;
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const qParts = ['trashed = false'];
  if (opts.query?.trim()) {
    const escaped = opts.query.trim().replace(/['\\]/g, '');
    qParts.push(`name contains '${escaped}'`);
  }
  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', qParts.join(' and '));
  url.searchParams.set('pageSize', String(limit));
  url.searchParams.set('fields', 'files(id,name,mimeType,modifiedTime,size)');

  const res = await transport(url.toString(), {
    method: 'GET',
    signal: opts.signal,
    redirect: 'error',
    credentials: 'omit',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Google Drive list failed (${res.status})`);
  const buf = await readBoundedResponse(res, 2_000_000, opts.signal ?? AbortSignal.timeout(15_000));
  const data = JSON.parse(buf.toString('utf8')) as {
    files?: Array<{ id?: string; name?: string; mimeType?: string; modifiedTime?: string; size?: string }>;
  };
  return (data.files ?? [])
    .filter((f): f is { id: string; name: string; mimeType: string; modifiedTime?: string; size?: string } =>
      Boolean(f.id && f.name),
    )
    .map(f => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType ?? 'application/octet-stream',
      ...(f.modifiedTime ? { modifiedTime: f.modifiedTime } : {}),
      ...(f.size ? { size: Number(f.size) } : {}),
    }));
}

/** Downloads a Drive file (auto-exporting Google Docs as `.docx`) bounded to 25 MB. */
export async function downloadDriveFile(
  accessToken: string,
  fileId: string,
  mimeType: string,
  opts: { transport?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ bytes: Uint8Array; exportExtension?: string }> {
  const transport = opts.transport ?? fetch;
  const isGoogleDoc = mimeType === GOOGLE_DOC_MIME;
  const url = isGoogleDoc
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(DOCX_MIME)}`
    : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;

  const res = await transport(url, {
    method: 'GET',
    signal: opts.signal,
    redirect: 'error',
    credentials: 'omit',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Google Drive download failed (${res.status})`);
  const buf = await readBoundedResponse(res, MAX_CLOUD_FILE_BYTES, opts.signal ?? AbortSignal.timeout(30_000));
  return {
    bytes: new Uint8Array(buf),
    ...(isGoogleDoc ? { exportExtension: '.docx' } : {}),
  };
}
