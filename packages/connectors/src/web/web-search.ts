import { z } from 'zod';
import { readBoundedResponse } from '../authority/courtlistener';
import { withPublisherLimit } from '../authority/ecfr';

const MAX_BYTES = 2_000_000;

export const WebSearchQuery = z
  .object({
    query: z.string().trim().min(2).max(400),
    limit: z.number().int().min(1).max(10).default(5),
  })
  .strict();
export type WebSearchQuery = z.infer<typeof WebSearchQuery>;

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  provider: 'brave' | 'tavily' | 'exa';
  query: string;
  retrievedAt: string;
  hits: WebSearchHit[];
}

export interface WebSearchConfig {
  braveApiKey?: string;
  tavilyApiKey?: string;
  exaApiKey?: string;
  transport?: typeof fetch;
  now?: () => Date;
}

export function resolveWebSearchProvider(
  cfg: WebSearchConfig,
  env: NodeJS.ProcessEnv = process.env,
): { provider: 'brave' | 'tavily' | 'exa'; apiKey: string } | null {
  const brave = cfg.braveApiKey ?? env['BRAVE_API_KEY'];
  if (brave) return { provider: 'brave', apiKey: brave };
  const tavily = cfg.tavilyApiKey ?? env['TAVILY_API_KEY'];
  if (tavily) return { provider: 'tavily', apiKey: tavily };
  const exa = cfg.exaApiKey ?? env['EXA_API_KEY'];
  if (exa) return { provider: 'exa', apiKey: exa };
  return null;
}

export async function runWebSearch(
  raw: WebSearchQuery,
  signal: AbortSignal,
  cfg: WebSearchConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebSearchResult> {
  const input = WebSearchQuery.parse(raw);
  const resolved = resolveWebSearchProvider(cfg, env);
  if (!resolved) {
    throw new Error(
      'No standalone web search API key configured (BRAVE_API_KEY, TAVILY_API_KEY, or EXA_API_KEY). ' +
        'Use provider-native web search, primary-law connectors (eCFR, U.S. Code, CourtListener, SEC EDGAR), or add a search key in Settings.',
    );
  }
  const transport = cfg.transport ?? fetch;
  const now = cfg.now ?? (() => new Date());

  return withPublisherLimit(signal, async combined => {
    if (resolved.provider === 'brave') {
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${input.limit}`;
      const res = await transport(url, {
        method: 'GET',
        signal: combined,
        redirect: 'error',
        credentials: 'omit',
        headers: { Accept: 'application/json', 'X-Subscription-Token': resolved.apiKey },
      });
      if (!res.ok) throw new Error(`Brave Search failed (${res.status}).`);
      const data = JSON.parse((await readBoundedResponse(res, MAX_BYTES, combined)).toString('utf8')) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
      };
      return {
        provider: 'brave',
        query: input.query,
        retrievedAt: now().toISOString(),
        hits: (data.web?.results ?? []).slice(0, input.limit).map(r => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          snippet: (r.description ?? '').slice(0, 500),
        })),
      };
    }

    if (resolved.provider === 'tavily') {
      const res = await transport('https://api.tavily.com/search', {
        method: 'POST',
        signal: combined,
        redirect: 'error',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: resolved.apiKey, query: input.query, max_results: input.limit }),
      });
      if (!res.ok) throw new Error(`Tavily Search failed (${res.status}).`);
      const data = JSON.parse((await readBoundedResponse(res, MAX_BYTES, combined)).toString('utf8')) as {
        results?: Array<{ title?: string; url?: string; content?: string }>;
      };
      return {
        provider: 'tavily',
        query: input.query,
        retrievedAt: now().toISOString(),
        hits: (data.results ?? []).slice(0, input.limit).map(r => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          snippet: (r.content ?? '').slice(0, 500),
        })),
      };
    }

    const res = await transport('https://api.exa.ai/search', {
      method: 'POST',
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', 'x-api-key': resolved.apiKey },
      body: JSON.stringify({ query: input.query, numResults: input.limit, contents: { text: true } }),
    });
    if (!res.ok) throw new Error(`Exa Search failed (${res.status}).`);
    const data = JSON.parse((await readBoundedResponse(res, MAX_BYTES, combined)).toString('utf8')) as {
      results?: Array<{ title?: string; url?: string; text?: string }>;
    };
    return {
      provider: 'exa',
      query: input.query,
      retrievedAt: now().toISOString(),
      hits: (data.results ?? []).slice(0, input.limit).map(r => ({
        title: r.title ?? r.url ?? '',
        url: r.url ?? '',
        snippet: (r.text ?? '').slice(0, 500),
      })),
    };
  });
}
