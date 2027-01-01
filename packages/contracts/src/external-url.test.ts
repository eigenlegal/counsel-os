import { describe, expect, test } from 'bun:test';
import { escapeUntrustedText, MAX_EXTERNAL_URL_LENGTH, parseExternalUrl } from './external-url';

describe('M5: external links', () => {
  test('accepts only absolute http(s) addresses and shows their real host', () => {
    expect(parseExternalUrl('https://www.ecfr.gov/current')).toEqual({
      href: 'https://www.ecfr.gov/current',
      host: 'www.ecfr.gov',
    });
    // The first letter is Cyrillic. The normalized host shows it.
    expect(parseExternalUrl('https://\u0430pple.example/')?.host).toStartWith('xn--');
    for (const bad of [undefined, '', '/matters/a', 'javascript:alert(1)', 'mailto:a@b.example', 'https://a.example@b.example/']) {
      expect(parseExternalUrl(bad)).toBeNull();
    }
    expect(parseExternalUrl(`https://a.example/${'x'.repeat(MAX_EXTERNAL_URL_LENGTH)}`)).toBeNull();
  });

  test('untrusted text shows control and direction characters as escapes', () => {
    expect(escapeUntrustedText('npx -y a\u202Eb\u001b[2K\n')).toBe('npx -y a\\u202eb\\u001b[2K\\u000a');
  });
});
