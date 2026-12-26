import { readBoundedResponse } from '../authority/courtlistener';
import type { CloudDriveFile } from './google-drive';
import type { OAuthProviderConfig } from './oauth';

const MAX_CLOUD_FILE_BYTES = 25_000_000;

export function microsoft365OAuthConfig(clientId: string, tenant = 'common'): OAuthProviderConfig {
  return {
    id: 'microsoft_365',
    authorizeUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    clientId,
    scopes: ['offline_access', 'Files.ReadWrite', 'User.Read'],
  };
}

export async function listOneDriveFiles(
  accessToken: string,
  opts: { query?: string; limit?: number; transport?: typeof fetch; signal?: AbortSignal } = {},
): Promise<CloudDriveFile[]> {
  const transport = opts.transport ?? fetch;
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const url = opts.query?.trim()
    ? `https://graph.microsoft.com/v1.0/me/drive/root/search(q='${encodeURIComponent(opts.query.trim())}')?$top=${limit}`
    : `https://graph.microsoft.com/v1.0/me/drive/root/children?$top=${limit}`;

  const res = await transport(url, {
    method: 'GET',
    signal: opts.signal,
    redirect: 'error',
    credentials: 'omit',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Microsoft 365 OneDrive list failed (${res.status})`);
  const buf = await readBoundedResponse(res, 2_000_000, opts.signal ?? AbortSignal.timeout(15_000));
  const data = JSON.parse(buf.toString('utf8')) as {
    value?: Array<{
      id?: string;
      name?: string;
      file?: { mimeType?: string };
      lastModifiedDateTime?: string;
      size?: number;
    }>;
  };
  return (data.value ?? [])
    .filter((f): f is { id: string; name: string; file?: { mimeType?: string }; lastModifiedDateTime?: string; size?: number } =>
      Boolean(f.id && f.name && f.file),
    )
    .map(f => ({
      id: f.id,
      name: f.name,
      mimeType: f.file?.mimeType ?? 'application/octet-stream',
      ...(f.lastModifiedDateTime ? { modifiedTime: f.lastModifiedDateTime } : {}),
      ...(typeof f.size === 'number' ? { size: f.size } : {}),
    }));
}

export async function downloadOneDriveFile(
  accessToken: string,
  itemId: string,
  opts: { transport?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  const transport = opts.transport ?? fetch;
  // Microsoft Graph /content redirects to a pre-authenticated download URL; follow 1 HTTPS hop safely.
  const first = await transport(
    `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(itemId)}/content`,
    {
      method: 'GET',
      signal: opts.signal,
      redirect: 'manual',
      credentials: 'omit',
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  let res = first;
  if (first.status >= 300 && first.status < 400) {
    const loc = first.headers.get('location');
    if (!loc || !loc.startsWith('https://')) {
      throw new Error('Microsoft 365 download returned an invalid redirect location.');
    }
    res = await transport(loc, {
      method: 'GET',
      signal: opts.signal,
      redirect: 'error',
      credentials: 'omit',
    });
  }
  if (!res.ok) throw new Error(`Microsoft 365 download failed (${res.status})`);
  const buf = await readBoundedResponse(res, MAX_CLOUD_FILE_BYTES, opts.signal ?? AbortSignal.timeout(30_000));
  return new Uint8Array(buf);
}
