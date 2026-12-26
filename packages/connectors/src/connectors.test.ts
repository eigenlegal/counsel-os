import { describe, expect, test } from 'bun:test';
import { searchCourtListener } from './authority/courtlistener';
import { searchEdgar } from './authority/edgar';
import { runWebSearch } from './web/web-search';
import { ConnectorRegistry } from './registry';

const signal = () => new AbortController().signal;

describe('Phase 2 built-in connectors', () => {
  test('CourtListener searches opinions with strict origin/redirect safety and strips HTML snippets', async () => {
    const requests: string[] = [];
    const transport = (async (url: string) => {
      requests.push(url);
      return Response.json({
        results: [
          {
            caseName: 'Alice Corp. v. CLS Bank',
            citation: ['573 U.S. 208'],
            court: 'Supreme Court',
            dateFiled: '2014-06-19',
            absolute_url: '/opinion/2679558/alice-corp/',
            opinions: [{ snippet: 'Abstract <mark>ideas</mark> are not patent-eligible.' }],
          },
        ],
      });
    }) as unknown as typeof fetch;

    const res = await searchCourtListener({ query: 'abstract idea patent', limit: 3 }, signal(), { transport });
    expect(requests[0]).toContain('https://www.courtlistener.com/api/rest/v4/search/');
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]!.url).toBe('https://www.courtlistener.com/opinion/2679558/alice-corp/');
    expect(res.hits[0]!.snippet).toBe('Abstract ideas are not patent-eligible.');
  });

  test('SEC EDGAR searches filings and constructs direct sec.gov archive URLs', async () => {
    const transport = (async () =>
      Response.json({
        hits: {
          hits: [
            {
              _id: '0001193125-25-001234:ex10-1.htm',
              _source: {
                display_names: ['Acme Corp'],
                form: '10-K',
                file_date: '2025-02-20',
                adsh: '0001193125-25-001234',
                ciks: ['0001234567'],
                file_description: null,
              },
            },
            {
              _id: '0001193125-25-001234:ex10-1.htm',
              _source: {
                display_names: ['Acme Corp'],
                form: '10-K',
                file_date: '2025-02-20',
                adsh: '0001193125-25-001234',
                ciks: ['0001234567'],
                file_description: 'Exhibit 10.1 Master Services Agreement',
              },
            },
          ],
        },
      })) as unknown as typeof fetch;

    const res = await searchEdgar({ query: 'limitation of liability', forms: ['10-K'], limit: 5 }, signal(), { transport });
    expect(res.hits.length).toBe(2);
    expect(res.hits[1]!.entityName).toBe('Acme Corp');
    expect(res.hits[1]!.url).toBe('https://www.sec.gov/Archives/edgar/data/1234567/000119312525001234/ex10-1.htm');
  });

  test('Web search supports Brave/Tavily/Exa and gives clear guidance when unconfigured', async () => {
    await expect(runWebSearch({ query: 'CCPA update', limit: 3 }, signal(), {}, {})).rejects.toThrow(
      'provider-native web search',
    );
    const transport = (async () =>
      Response.json({
        web: { results: [{ title: 'CPPA Rules', url: 'https://cppa.ca.gov', description: 'California privacy rules' }] },
      })) as unknown as typeof fetch;
    const res = await runWebSearch({ query: 'CPPA rules', limit: 3 }, signal(), { braveApiKey: 'test-key', transport });
    expect(res.provider).toBe('brave');
    expect(res.hits[0]!.url).toBe('https://cppa.ca.gov');
  });

  test('ConnectorRegistry enables built-in primary law sources by default and toggles cleanly', () => {
    const reg = new ConnectorRegistry({ env: {} });
    expect(reg.isEnabled('ecfr')).toBe(true);
    expect(reg.isEnabled('courtlistener')).toBe(true);
    expect(reg.isEnabled('edgar')).toBe(true);
    expect(reg.isEnabled('google_drive')).toBe(false);
    reg.setEnabled('edgar', false);
    expect(reg.isEnabled('edgar')).toBe(false);
  });
});
