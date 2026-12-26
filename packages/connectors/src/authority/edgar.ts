import { z } from 'zod';
import { readBoundedResponse } from './courtlistener';
import { withPublisherLimit } from './ecfr';

const EFTS_HOST = 'https://efts.sec.gov';
const SEC_ARCHIVE = 'https://www.sec.gov/Archives/edgar/data';
const MAX_BYTES = 2_000_000;

export const EdgarQuery = z
  .object({
    query: z.string().trim().min(2).max(300),
    forms: z.array(z.string().regex(/^[A-Z0-9\-/]{1,12}$/)).max(5).optional(),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
    limit: z.number().int().min(1).max(20).default(5),
  })
  .strict();
export type EdgarQuery = z.infer<typeof EdgarQuery>;

export interface EdgarFilingHit {
  entityName: string;
  form: string;
  filedAt: string;
  accessionNumber: string;
  fileDescription: string;
  url: string;
}

export interface EdgarSearchResult {
  query: string;
  retrievedAt: string;
  hits: EdgarFilingHit[];
  notes: string[];
}

export const EDGAR_LIMITS = [
  'SEC EDGAR filings and material contract exhibits (e.g., Exhibit 10.x) are public precedent examples, not legal advice or house standards. Verify redactions, amendments, and governing law before relying on any clause.',
];

const RawHitRow = z.object({
  _id: z.string().nullish(),
  _source: z
    .object({
      display_names: z.array(z.string()).nullish(),
      form: z.string().nullish(),
      file_date: z.string().nullish(),
      adsh: z.string().nullish(),
      ciks: z.array(z.string()).nullish(),
      file_description: z.string().nullish(),
    })
    .nullish(),
});

export async function searchEdgar(
  raw: EdgarQuery,
  signal: AbortSignal,
  opts: { transport?: typeof fetch; userAgent?: string; env?: NodeJS.ProcessEnv; now?: () => Date } = {},
): Promise<EdgarSearchResult> {
  const input = EdgarQuery.parse(raw);
  const transport = opts.transport ?? fetch;
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());

  return withPublisherLimit(signal, async combined => {
    const params = new URLSearchParams({ q: input.query });
    if (input.forms && input.forms.length > 0) params.set('forms', input.forms.join(','));
    if (input.startDate || input.endDate) {
      params.set('dateRange', 'custom');
      if (input.startDate) params.set('startdt', input.startDate);
      if (input.endDate) params.set('enddt', input.endDate);
    }

    const userAgent =
      opts.userAgent ?? env['COUNSEL_OS_EDGAR_USER_AGENT'] ?? 'Counsel-OS/2.0 (self-hosted desktop client)';

    const res = await transport(`${EFTS_HOST}/LATEST/search-index?${params.toString()}`, {
      method: 'GET',
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
      headers: {
        Accept: 'application/json',
        'User-Agent': userAgent,
      },
    });
    if (!res.ok || res.redirected) {
      await res.body?.cancel();
      throw new Error(`SEC EDGAR search failed (${res.status}).`);
    }
    if (res.url && new URL(res.url).origin !== EFTS_HOST) {
      await res.body?.cancel();
      throw new Error('Unexpected SEC EDGAR response origin.');
    }

    const buf = await readBoundedResponse(res, MAX_BYTES, combined);
    const json = JSON.parse(buf.toString('utf8')) as { hits?: { hits?: unknown[] } };
    const rawItems = Array.isArray(json.hits?.hits) ? json.hits.hits : [];

    const hits: EdgarFilingHit[] = [];
    for (const item of rawItems) {
      if (hits.length >= input.limit) break;
      const parsed = RawHitRow.safeParse(item);
      if (!parsed.success) continue;
      const s = parsed.data._source ?? {};
      const adsh = s.adsh ?? '';
      const cikRaw = s.ciks?.[0] ?? '';
      const cikNum = cikRaw.replace(/^0+/, '');
      const adshNoDash = adsh.replace(/-/g, '');
      const docPart = parsed.data._id?.includes(':') ? parsed.data._id.split(':')[1] : '';
      const url =
        cikNum && adshNoDash && docPart
          ? `${SEC_ARCHIVE}/${encodeURIComponent(cikNum)}/${encodeURIComponent(adshNoDash)}/${encodeURIComponent(docPart)}`
          : `https://www.sec.gov/edgar/search/#/q=${encodeURIComponent(input.query)}`;
      hits.push({
        entityName: s.display_names?.[0] ?? 'SEC Filer',
        form: s.form ?? 'Filing',
        filedAt: s.file_date ?? '',
        accessionNumber: adsh,
        fileDescription: s.file_description ?? '',
        url,
      });
    }

    return {
      query: input.query,
      retrievedAt: now().toISOString(),
      hits,
      notes: [...EDGAR_LIMITS],
    };
  });
}
