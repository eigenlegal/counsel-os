import { z } from 'zod';
import { withPublisherLimit } from './ecfr';

const HOST = 'https://www.courtlistener.com';
const MAX_BYTES = 2_000_000;

export const CourtListenerQuery = z
  .object({
    query: z.string().trim().min(2).max(300),
    court: z.string().regex(/^[a-z0-9]{1,20}$/).optional(),
    filedAfter: z.iso.date().optional(),
    filedBefore: z.iso.date().optional(),
    limit: z.number().int().min(1).max(20).default(5),
  })
  .strict();
export type CourtListenerQuery = z.infer<typeof CourtListenerQuery>;

export interface CaseLawHit {
  caseName: string;
  citation: string[];
  court: string;
  dateFiled: string | null;
  url: string;
  snippet: string;
}

export interface CourtListenerResult {
  query: string;
  retrievedAt: string;
  hits: CaseLawHit[];
  notes: string[];
}

export const COURTLISTENER_LIMITS = [
  'Results come from Free Law Project / CourtListener public opinion search. Verify subsequent appellate history (Shepardizing / KeyCiting) and full opinion text before relying on any precedent.',
];

/** Streaming byte-bounded reader so oversized upstream payloads are aborted mid-stream (M6). */
export async function readBoundedResponse(res: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Upstream response exceeded ${Math.round(maxBytes / 1_000_000)} MB safety limit.`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

const RawOpinion = z.object({
  snippet: z.string().nullish(),
});

const RawResultRow = z.object({
  caseName: z.string().nullish(),
  caseNameFull: z.string().nullish(),
  citation: z.array(z.string()).nullish(),
  court: z.string().nullish(),
  court_id: z.string().nullish(),
  dateFiled: z.string().nullish(),
  absolute_url: z.string().nullish(),
  snippet: z.string().nullish(),
  opinions: z.array(RawOpinion).nullish(),
});

function stripHtmlTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

export async function searchCourtListener(
  raw: CourtListenerQuery,
  signal: AbortSignal,
  opts: { transport?: typeof fetch; apiToken?: string; env?: NodeJS.ProcessEnv; now?: () => Date } = {},
): Promise<CourtListenerResult> {
  const input = CourtListenerQuery.parse(raw);
  const transport = opts.transport ?? fetch;
  const env = opts.env ?? process.env;
  const token = opts.apiToken ?? env['COURTLISTENER_API_TOKEN'];
  const now = opts.now ?? (() => new Date());

  return withPublisherLimit(signal, async combined => {
    const params = new URLSearchParams({
      q: input.query,
      type: 'o',
      page_size: String(input.limit),
    });
    if (input.court) params.set('court', input.court);
    if (input.filedAfter) params.set('filed_after', input.filedAfter);
    if (input.filedBefore) params.set('filed_before', input.filedBefore);

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'Counsel-OS/2.0 (legal case lookup)',
    };
    if (token) headers['Authorization'] = `Token ${token}`;

    const res = await transport(`${HOST}/api/rest/v4/search/?${params.toString()}`, {
      method: 'GET',
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
      headers,
    });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new Error(
        'CourtListener v4 API requires a free API token. Add COURTLISTENER_API_TOKEN in Settings › Connectors (free account at courtlistener.com).',
      );
    }
    if (!res.ok || res.redirected) {
      await res.body?.cancel();
      throw new Error(`CourtListener search failed (${res.status}).`);
    }
    if (res.url && new URL(res.url).origin !== HOST) {
      await res.body?.cancel();
      throw new Error('Unexpected CourtListener response origin.');
    }

    const buf = await readBoundedResponse(res, MAX_BYTES, combined);
    const json = JSON.parse(buf.toString('utf8')) as { results?: unknown[] };
    const rawItems = Array.isArray(json.results) ? json.results : [];

    const hits: CaseLawHit[] = [];
    for (const item of rawItems) {
      if (hits.length >= input.limit) break;
      const parsed = RawResultRow.safeParse(item);
      if (!parsed.success) continue;
      const r = parsed.data;
      const rel = r.absolute_url?.startsWith('/') ? r.absolute_url : '';
      // CourtListener v4 nests snippets under `opinions[].snippet`; accept top-level too for compatibility (H9).
      const nestedSnippet = (r.opinions ?? [])
        .map(o => o.snippet ?? '')
        .filter(Boolean)
        .join(' … ');
      const rawSnippet = nestedSnippet || r.snippet || '';
      hits.push({
        caseName: r.caseName ?? r.caseNameFull ?? 'Untitled Opinion',
        citation: r.citation ?? [],
        court: r.court ?? r.court_id ?? 'unknown',
        dateFiled: r.dateFiled ?? null,
        url: rel ? `${HOST}${rel}` : HOST,
        snippet: stripHtmlTags(rawSnippet).slice(0, 500),
      });
    }

    return {
      query: input.query,
      retrievedAt: now().toISOString(),
      hits,
      notes: [...COURTLISTENER_LIMITS],
    };
  });
}
