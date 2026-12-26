import { z } from 'zod';
import { Locality } from './providers';

export const ConnectorKind = z.enum([
  'ecfr',
  'uscode',
  'courtlistener',
  'edgar',
  'public_web',
  'web_search',
  'browse',
  'google_drive',
  'microsoft_365',
  'mcp',
]);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

export const ConnectorStatus = z.object({
  id: z.string(),
  kind: ConnectorKind,
  name: z.string(),
  locality: Locality,
  enabled: z.boolean(),
  connected: z.boolean(),
  requiresAuth: z.boolean(),
  description: z.string(),
});
export type ConnectorStatus = z.infer<typeof ConnectorStatus>;

export const WebLink = z.object({
  url: z.string(),
  title: z.string(),
});
export type WebLink = z.infer<typeof WebLink>;
