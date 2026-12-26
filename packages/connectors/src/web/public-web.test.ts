import { describe, expect, test } from 'bun:test';
import { extractWebHtml, publicAddress, publicUrl, textUrls } from './public-web';

describe('public-web SSRF guard and inert HTML extractor', () => {
  test('blocks private, loopback, link-local, and credentialed URLs', () => {
    expect(publicAddress('127.0.0.1')).toBe(false);
    expect(publicAddress('10.0.0.5')).toBe(false);
    expect(publicAddress('169.254.169.254')).toBe(false);
    expect(publicAddress('192.168.1.1')).toBe(false);
    expect(publicAddress('93.184.216.34')).toBe(true);
    expect(() => publicUrl('http://127.0.0.1/secret')).toThrow();
    expect(() => publicUrl('https://user:pass@example.com/doc')).toThrow();
    expect(() => publicUrl('https://intranet.internal/doc')).toThrow();
    expect(publicUrl('https://www.sec.gov/edgar#section').href).toBe('https://www.sec.gov/edgar');
  });

  test('extracts readable body and inert links while stripping scripts', () => {
    const html = `<html><head><title>FTC Rule</title><script>alert(1)</script></head><body><main><h1>Safeguards Rule</h1><p>${'Compliance requires written information security programs. '.repeat(4)}</p><a href="/guidance">Guidance</a></main></body></html>`;
    const result = extractWebHtml(Buffer.from(html, 'utf8'), 'https://www.ftc.gov/rule', 'text/html; charset=utf-8');
    expect(result.title).toBe('FTC Rule');
    expect(result.extracted.body).toContain('Safeguards Rule');
    expect(result.extracted.body).not.toContain('alert(1)');
    expect(result.links).toEqual([{ url: 'https://www.ftc.gov/guidance', title: 'Guidance' }]);
    expect(textUrls('See https://www.ftc.gov/rule. And http://127.0.0.1/bad')).toEqual(['https://www.ftc.gov/rule']);
  });
});
