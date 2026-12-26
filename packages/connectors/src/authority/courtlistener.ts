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

const RawSearchResponse = z.object({
  results: z
    .array(
      z.object({
        caseName: z.string().optional(),
        caseNameFull: z.string().optional(),
        citation: z.array(z.string()).optional(),
        court: z.string().optional(),
        court_id: z.string().optional(),
        dateFiled: z.string().nullable().optional(),
        absolute_url: z.string().optional(),
        snippet: z.string().optional(),
      }),
    )
    .default([]),
});

function stripHtmlTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

export async function searchCourtListener(
  raw: CourtListenerQuery,
  signal: AbortSignal,
  opts: { transport?: typeof fetch; apiToken?: string; now?: () => Date } = {},
): Promise<CourtListenerResult> {
  const input = CourtListenerQuery.parse(raw);
  const transport = opts.transport ?? fetch;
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
    if (opts.apiToken) headers['Authorization'] = `Token ${opts.apiToken}`;

    const res = await transport(`${HOST}/api/rest/v4/search/?${params.toString()}`, {
      method: 'GET',
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
      headers,
    });
    if (!res.ok || res.redirected) {
      await res.body?.cancel();
      throw new Error(`CourtListener search failed (${res.status}).`);
    }
    if (res.url && new URL(res.url).origin !== HOST) {
      await res.body?.cancel();
      throw new Error('Unexpected CourtListener response origin.');
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_BYTES) throw new Error('CourtListener response exceeded 2 MB safety limit.');
    const parsed = RawSearchResponse.parse(JSON.parse(buf.toString('utf8')));
    const hits: CaseLawHit[] = parsed.results.slice(0, input.limit).map(r => {
      const rel = r.absolute_url?.startsWith('/') ? r.absolute_url : '';
      return {
        caseName: r.caseName ?? r.caseNameFull ?? 'Untitled Opinion',
        citation: r.citation ?? [],
        court: r.court ?? r.court_id ?? 'unknown',
        dateFiled: r.dateFiled ?? null,
        url: rel ? `${HOST}${rel}` : HOST,
        snippet: stripHtmlTags(r.snippet ?? '').slice(0, 500),
      };
    });

    return {
      query: input.query,
      retrievedAt: now().toISOString(),
      hits,
      notes: [...COURTLISTENER_LIMITS],
    };
  });
}
