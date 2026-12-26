import type { ConnectorKind, ConnectorStatus } from '@counsel-os/contracts';
import { resolveWebSearchProvider, type WebSearchConfig } from './web/web-search';

export interface ConnectorRegistryOptions {
  webSearch?: WebSearchConfig;
  env?: NodeJS.ProcessEnv;
}

/**
 * Tracks built-in primary-law/research connectors plus cloud/external MCP
 * connectors, exposing lawyer-friendly status rows and enable/disable toggles.
 */
export class ConnectorRegistry {
  private readonly enabled = new Map<string, boolean>([
    ['ecfr', true],
    ['uscode', true],
    ['courtlistener', true],
    ['edgar', true],
    ['public_web', true],
    ['web_search', true],
    ['browse', false],
    ['google_drive', false],
    ['microsoft_365', false],
  ]);

  constructor(private readonly opts: ConnectorRegistryOptions = {}) {}

  setEnabled(id: string, value: boolean): ConnectorStatus {
    if (!this.enabled.has(id)) throw new Error(`unknown connector: ${id}`);
    this.enabled.set(id, value);
    return this.list().find(c => c.id === id)!;
  }

  isEnabled(id: string): boolean {
    return this.enabled.get(id) ?? false;
  }

  list(): ConnectorStatus[] {
    const searchConfigured = resolveWebSearchProvider(this.opts.webSearch ?? {}, this.opts.env) !== null;
    const rows: Array<Omit<ConnectorStatus, 'enabled'>> = [
      {
        id: 'ecfr',
        kind: 'ecfr',
        name: 'eCFR (Federal Regulations)',
        locality: 'cloud',
        connected: true,
        requiresAuth: false,
        description: 'Live U.S. Code of Federal Regulations XML lookup with currency dates.',
      },
      {
        id: 'uscode',
        kind: 'uscode',
        name: 'U.S. Code (Federal Statutes)',
        locality: 'cloud',
        connected: true,
        requiresAuth: false,
        description: 'Live U.S. House Office of the Law Revision Counsel statute sections.',
      },
      {
        id: 'courtlistener',
        kind: 'courtlistener',
        name: 'CourtListener (Case Law)',
        locality: 'cloud',
        connected: true,
        requiresAuth: false,
        description: 'Free Law Project opinion search across federal and state courts.',
      },
      {
        id: 'edgar',
        kind: 'edgar',
        name: 'SEC EDGAR (Filings & Precedent)',
        locality: 'cloud',
        connected: true,
        requiresAuth: false,
        description: 'Public SEC filings and Exhibit 10 material contracts for market precedent.',
      },
      {
        id: 'public_web',
        kind: 'public_web',
        name: 'Public Web Fetch',
        locality: 'cloud',
        connected: true,
        requiresAuth: false,
        description: 'SSRF-safe retrieval of cited agency guidance, policies, and public PDFs.',
      },
      {
        id: 'web_search',
        kind: 'web_search',
        name: 'Web Search',
        locality: 'cloud',
        connected: searchConfigured,
        requiresAuth: false,
        description: searchConfigured
          ? 'Configured with search API key (plus provider-native search).'
          : 'Uses provider-native web search by default; optionally add Brave, Tavily, or Exa key.',
      },
      {
        id: 'browse',
        kind: 'browse',
        name: 'Headless Browser',
        locality: 'cloud',
        connected: false,
        requiresAuth: false,
        description: 'Local Playwright Chromium for authenticated portals, data rooms, and registries.',
      },
      {
        id: 'google_drive',
        kind: 'google_drive',
        name: 'Google Drive',
        locality: 'cloud',
        connected: false,
        requiresAuth: true,
        description: 'Import and export Word/PDF drafts directly from Google Drive.',
      },
      {
        id: 'microsoft_365',
        kind: 'microsoft_365',
        name: 'Microsoft 365 / OneDrive',
        locality: 'cloud',
        connected: false,
        requiresAuth: true,
        description: 'Connect OneDrive and SharePoint document libraries.',
      },
    ];
    return rows.map(r => ({ ...r, enabled: this.isEnabled(r.id) }));
  }

  hasKind(kind: ConnectorKind): boolean {
    return this.list().some(c => c.kind === kind && c.enabled);
  }
}
