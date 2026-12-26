import { z } from 'zod';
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

const RawEftsResponse = z.object({
  hits: z
    .object({
      hits: z
        .array(
          z.object({
            _id: z.string().optional(),
            _source: z
              .object({
                display_names: z.array(z.string()).optional(),
                form: z.string().optional(),
                file_date: z.string().optional(),
                adsh: z.string().optional(),
                ciks: z.array(z.string()).optional(),
                file_description: z.string().optional(),
                file_num: z.array(z.string()).optional(),
              })
              .optional(),
          }),
        )
        .default([]),
    })
    .optional(),
});

export async function searchEdgar(
  raw: EdgarQuery,
  signal: AbortSignal,
  opts: { transport?: typeof fetch; userAgent?: string; now?: () => Date } = {},
): Promise<EdgarSearchResult> {
  const input = EdgarQuery.parse(raw);
  const transport = opts.transport ?? fetch;
  const now = opts.now ?? (() => new Date());

  return withPublisherLimit(signal, async combined => {
    const params = new URLSearchParams({ q: input.query });
    if (input.forms && input.forms.length > 0) params.set('forms', input.forms.join(','));
    if (input.startDate || input.endDate) {
      params.set('dateRange', 'custom');
      if (input.startDate) params.set('startdt', input.startDate);
      if (input.endDate) params.set('enddt', input.endDate);
    }

    const res = await transport(`${EFTS_HOST}/LATEST/search-index?${params.toString()}`, {
      method: 'GET',
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
      headers: {
        Accept: 'application/json',
        // SEC EDGAR requires a descriptive contact User-Agent.
        'User-Agent': opts.userAgent ?? 'Counsel-OS/2.0 (legal-research@eigenlegal.com)',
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

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_BYTES) throw new Error('SEC EDGAR response exceeded 2 MB safety limit.');
    const parsed = RawEftsResponse.parse(JSON.parse(buf.toString('utf8')));
    const items = parsed.hits?.hits ?? [];

    const hits: EdgarFilingHit[] = items.slice(0, input.limit).map(item => {
      const s = item._source ?? {};
      const adsh = s.adsh ?? '';
      const cikRaw = s.ciks?.[0] ?? '';
      const cikNum = cikRaw.replace(/^0+/, '');
      const adshNoDash = adsh.replace(/-/g, '');
      const docPart = item._id?.includes(':') ? item._id.split(':')[1] : '';
      const url =
        cikNum && adshNoDash && docPart
          ? `${SEC_ARCHIVE}/${encodeURIComponent(cikNum)}/${encodeURIComponent(adshNoDash)}/${encodeURIComponent(docPart)}`
          : `https://www.sec.gov/edgar/search/#/q=${encodeURIComponent(input.query)}`;
      return {
        entityName: s.display_names?.[0] ?? 'SEC Filer',
        form: s.form ?? 'Filing',
        filedAt: s.file_date ?? '',
        accessionNumber: adsh,
        fileDescription: s.file_description ?? '',
        url,
      };
    });

    return {
      query: input.query,
      retrievedAt: now().toISOString(),
      hits,
      notes: [...EDGAR_LIMITS],
    };
  });
}
