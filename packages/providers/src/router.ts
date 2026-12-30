import {
  PrivacyViolationError,
  type MatterLocality,
  type TaskId,
} from '@counsel-os/contracts';
import type { ProviderDriver } from './types';

export interface RouteScore {
  providerId: string;
  meanScore: number;
  meanCostUsd: number | null;
  medianMs: number | null;
}

export interface RoutePolicy {
  minScore?: number;
  prefer?: 'quality' | 'cost' | 'latency';
  pinned?: string;
}

export interface RouteDecision {
  driver: ProviderDriver;
  reason: string;
}

const SCORE_BAND = 0.05;
const ENTERPRISE_AUTHS = new Set(['azure', 'sigv4', 'gcp']);

export function isProviderAllowedByLocality(driver: ProviderDriver, locality: MatterLocality): boolean {
  if (locality === 'standard') return true;
  if (locality === 'local_only') return driver.capabilities.locality === 'local';
  return driver.capabilities.locality === 'local' || ENTERPRISE_AUTHS.has(driver.capabilities.auth);
}

/**
 * Policy-first, score-backed provider router.
 * Locality policy ALWAYS wins: a `local_only` matter can never dispatch to a
 * cloud provider, even when explicitly requested or top-scored.
 */
export class ProviderRouter {
  private readonly drivers = new Map<string, ProviderDriver>();
  private defaultId: string | null = null;

  constructor(drivers: ProviderDriver[] = [], defaultId?: string) {
    for (const d of drivers) this.register(d);
    if (defaultId) this.setDefault(defaultId);
  }

  register(driver: ProviderDriver): void {
    this.drivers.set(driver.id, driver);
    if (this.defaultId === null) this.defaultId = driver.id;
  }

  /** Atomically replaces all registered drivers (e.g. when a vault tightens `credentialScope`). */
  replaceAll(drivers: ProviderDriver[], defaultId?: string | null): void {
    this.drivers.clear();
    this.defaultId = null;
    for (const d of drivers) this.register(d);
    if (defaultId && this.drivers.has(defaultId)) {
      this.defaultId = defaultId;
    }
  }

  list(): ProviderDriver[] {
    return [...this.drivers.values()];
  }

  get(id: string): ProviderDriver | undefined {
    return this.drivers.get(id);
  }

  setDefault(id: string): void {
    if (!this.drivers.has(id)) throw new Error(`cannot set default to unknown provider: ${id}`);
    this.defaultId = id;
  }

  getDefaultId(): string | null {
    return this.defaultId;
  }

  route(opts: {
    requestedId?: string;
    task?: TaskId;
    locality: MatterLocality;
    scores?: RouteScore[];
    policy?: RoutePolicy;
  }): RouteDecision {
    if (opts.requestedId) {
      const explicit = this.drivers.get(opts.requestedId);
      if (!explicit) throw new Error(`unknown provider: ${opts.requestedId}`);
      if (!isProviderAllowedByLocality(explicit, opts.locality)) {
        throw new PrivacyViolationError(
          `Matter locality is "${opts.locality}", so "${explicit.id}" (${explicit.capabilities.locality}) cannot be used.`,
        );
      }
      return { driver: explicit, reason: 'explicit selection' };
    }

    const allowed = this.list().filter(d => isProviderAllowedByLocality(d, opts.locality));
    if (allowed.length === 0) {
      throw new PrivacyViolationError(
        opts.locality === 'local_only'
          ? 'This matter stays on your computer (local_only), and no local model is configured.'
          : `No provider satisfies matter locality "${opts.locality}".`,
      );
    }

    // Score-backed routing among allowed providers
    const scores = opts.scores ?? [];
    if (opts.task && scores.length > 0) {
      const bar = opts.policy?.minScore ?? 0.7;
      const prefer = opts.policy?.prefer ?? 'quality';
      const candidates = scores
        .filter(s => s.meanScore >= bar)
        .map(s => ({ score: s, driver: allowed.find(d => d.id === s.providerId) }))
        .filter((c): c is { score: RouteScore; driver: ProviderDriver } => c.driver !== undefined);

      if (candidates.length > 0) {
        if (opts.policy?.pinned) {
          const hit = candidates.find(c => c.driver.id === opts.policy!.pinned);
          if (hit) return { driver: hit.driver, reason: `pinned for ${opts.task} (${hit.score.meanScore.toFixed(2)})` };
        }
        const best = candidates.reduce((a, b) => (b.score.meanScore > a.score.meanScore ? b : a));
        const peers = candidates.filter(c => best.score.meanScore - c.score.meanScore <= SCORE_BAND);
        let chosen = best;
        if (prefer === 'cost') {
          chosen = peers.reduce((a, b) => {
            if (b.score.meanCostUsd === null) return a;
            if (a.score.meanCostUsd === null) return b;
            return b.score.meanCostUsd < a.score.meanCostUsd ? b : a;
          });
        } else if (prefer === 'latency') {
          chosen = peers.reduce((a, b) => {
            if (b.score.medianMs === null) return a;
            if (a.score.medianMs === null) return b;
            return b.score.medianMs < a.score.medianMs ? b : a;
          });
        }
        return {
          driver: chosen.driver,
          reason: `scored ${chosen.score.meanScore.toFixed(2)} for ${opts.task}${prefer === 'quality' ? '' : ` by ${prefer}`}`,
        };
      }
    }

    // Default provider if allowed by locality
    if (this.defaultId) {
      const def = allowed.find(d => d.id === this.defaultId);
      if (def) return { driver: def, reason: 'default provider' };
    }

    // Best allowed provider (tools first, largest context window)
    const ranked = [...allowed].sort((a, b) => {
      if (a.capabilities.tools !== b.capabilities.tools) return a.capabilities.tools ? -1 : 1;
      return b.capabilities.contextTokens - a.capabilities.contextTokens;
    });
    return {
      driver: ranked[0]!,
      reason: opts.locality === 'local_only' ? 'local-only policy' : 'highest capability available',
    };
  }
}
