import type { ConnectorKind, ConnectorStatus } from '@counsel-os/contracts';
import { resolveWebSearchProvider, type WebSearchConfig } from './web/web-search';

export interface ConnectorRegistryOptions {
  webSearch?: WebSearchConfig;
  initialEnabled?: Record<string, boolean>;
  env?: NodeJS.ProcessEnv;
  courtListenerToken?: string;
  googleDriveConnected?: boolean;
  microsoft365Connected?: boolean;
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

  constructor(private readonly opts: ConnectorRegistryOptions = {}) {
    for (const [k, v] of Object.entries(opts.initialEnabled ?? {})) {
      if (this.enabled.has(k)) this.enabled.set(k, v);
    }
  }

  /** Effective environment scoped to the active vault (never raw process.env if overridden). */
  getEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  /** Rebuilds connector env, credentials, and toggles in place (e.g. on live vault scope change). */
  reconfigure(next: ConnectorRegistryOptions): void {
    this.opts.env = next.env;
    this.opts.courtListenerToken = next.courtListenerToken?.trim() || undefined;
    this.opts.googleDriveConnected = next.googleDriveConnected;
    this.opts.microsoft365Connected = next.microsoft365Connected;
    this.opts.webSearch = next.webSearch ? { ...next.webSearch } : {};
    if (next.initialEnabled) {
      for (const [k, v] of Object.entries(next.initialEnabled)) {
        if (this.enabled.has(k)) this.enabled.set(k, v);
      }
    }
  }

  setCourtListenerToken(token: string | undefined): void {
    this.opts.courtListenerToken = token?.trim() || undefined;
  }

  getCourtListenerToken(): string | undefined {
    const env = this.opts.env ?? process.env;
    return this.opts.courtListenerToken ?? env['COURTLISTENER_API_TOKEN'];
  }

  setWebSearchConfig(cfg: Partial<WebSearchConfig>): void {
    this.opts.webSearch = { ...(this.opts.webSearch ?? {}), ...cfg };
  }

  getWebSearchConfig(): WebSearchConfig {
    return this.opts.webSearch ?? {};
  }

  setCloudConnected(id: 'google_drive' | 'microsoft_365', connected: boolean): void {
    if (id === 'google_drive') this.opts.googleDriveConnected = connected;
    else this.opts.microsoft365Connected = connected;
  }

  snapshot(): Record<string, boolean> {
    return Object.fromEntries(this.enabled.entries());
  }

  setEnabled(id: string, value: boolean): ConnectorStatus {
    if (!this.enabled.has(id)) throw new Error(`unknown connector: ${id}`);
    this.enabled.set(id, value);
    return this.list().find(c => c.id === id)!;
  }

  isEnabled(id: string): boolean {
    return this.enabled.get(id) ?? false;
  }

  list(): ConnectorStatus[] {
    const env = this.opts.env ?? process.env;
    const searchConfigured = resolveWebSearchProvider(this.opts.webSearch ?? {}, env) !== null;
    const courtListenerConfigured = Boolean(this.opts.courtListenerToken ?? env['COURTLISTENER_API_TOKEN']);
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
        connected: courtListenerConfigured,
        requiresAuth: true,
        description: courtListenerConfigured
          ? 'Connected to Free Law Project federal and state opinion search.'
          : 'Free Law Project court opinion search (add a free CourtListener account token to connect).',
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
        description: 'Retrieve text from public agency guidance, policies, and regulatory PDFs.',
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
        connected: Boolean(this.opts.googleDriveConnected),
        requiresAuth: true,
        description: this.opts.googleDriveConnected
          ? 'Connected to Google Drive (import/export Word & Google Docs).'
          : 'Import and export Word/PDF drafts directly from Google Drive.',
      },
      {
        id: 'microsoft_365',
        kind: 'microsoft_365',
        name: 'Microsoft 365 / OneDrive',
        locality: 'cloud',
        connected: Boolean(this.opts.microsoft365Connected),
        requiresAuth: true,
        description: this.opts.microsoft365Connected
          ? 'Connected to Microsoft 365 / OneDrive.'
          : 'Connect OneDrive and SharePoint document libraries.',
      },
    ];
    return rows.map(r => ({ ...r, enabled: this.isEnabled(r.id) }));
  }

  hasKind(kind: ConnectorKind): boolean {
    return this.list().some(c => c.kind === kind && c.enabled);
  }
}
