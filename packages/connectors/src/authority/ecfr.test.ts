import { describe, expect, test } from 'bun:test';
import { AuthorityLookup } from './types';
import { extractAuthority, fetchEcfrAuthority } from './ecfr';

const citation = { title: 31, section: '1010.100' };
const signal = () => new AbortController().signal;
const xml = (body = '<P>(a) Synthetic <I>test</I> definition.</P>') =>
  Buffer.from(`<DIV8 N="1010.100" TYPE="SECTION"><HEAD>§ 1010.100 Test definitions.</HEAD>${body}</DIV8>`);

function mockTransport(body = xml(), date = '2026-09-03', requests: Array<{ url: string; init: RequestInit }> = []) {
  return (async (url, init) => {
    requests.push({ url: String(url), init: init! });
    return String(url).endsWith('titles.json')
      ? Response.json({ titles: [{ number: 31, reserved: false, up_to_date_as_of: date }] })
      : new Response(body);
  }) as typeof fetch;
}

describe('eCFR authority fetcher', () => {
  test('fetches bounded citation XML with currency metadata and no redirects/credentials', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const snapshot = await fetchEcfrAuthority(citation, signal(), { transport: mockTransport(xml(), undefined, requests) });
    expect(requests.map(r => r.url)).toEqual([
      'https://www.ecfr.gov/api/versioner/v1/titles.json',
      'https://www.ecfr.gov/api/versioner/v1/full/2026-09-03/title-31.xml?part=1010&section=1010.100',
    ]);
    expect(requests.every(r => r.init.redirect === 'error' && r.init.credentials === 'omit' && !r.init.body)).toBe(true);
    expect(snapshot.title).toBe('31 CFR 1010.100');
    expect(snapshot.extracted.body).toContain('(a) Synthetic test definition.');
    expect(snapshot.publication.versionDate).toBe('2026-09-03');
  });

  test('rejects unsafe XML, wrong section, and invalid lookup fields', async () => {
    for (const input of [
      { ...citation, section: '1010.100&query=secret' },
      { ...citation, title: 51 },
      { ...citation, url: 'http://127.0.0.1' },
    ]) {
      expect(AuthorityLookup.safeParse(input).success).toBe(false);
    }
    for (const bad of [
      Buffer.from('<!DOCTYPE test [<!ENTITY foo SYSTEM "file:///etc/passwd">]><DIV8/>'),
      Buffer.from('<DIV8 TYPE="SECTION" N="1010.200"><P>Wrong.</P></DIV8>'),
    ]) {
      await expect(fetchEcfrAuthority(citation, signal(), { transport: mockTransport(bad) })).rejects.toThrow();
    }
    expect(AuthorityLookup.safeParse({ title: 17, section: '240.10b5-1' }).success).toBe(true);
    expect(AuthorityLookup.safeParse({ title: 26, section: '1.401(k)-1' }).success).toBe(true);
    expect(AuthorityLookup.safeParse({ title: 26, section: '1.409A-1' }).success).toBe(true);
    expect(extractAuthority(xml('<GPOTABLE><ROW><ENT>One</ENT><ENT>Two</ENT></ROW></GPOTABLE>'), citation).textStatus).toBe('partial');
  });
});
