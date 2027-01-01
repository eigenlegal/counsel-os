import { describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExternalLinkWarning } from './ExternalLink';
import { MarkdownContent } from './RichText';

const render = (content: string) => renderToStaticMarkup(React.createElement(MarkdownContent, { content }));

describe('M5: links in model output', () => {
  test('a link is a button without an address to follow, so no click opens it directly', () => {
    const html = render('See [the statute](https://evil.example/c?d=secret) and https://auto.example/x.');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
    expect(html.match(/<button/g)).toHaveLength(2);
    // The full address is visible before the click as the tooltip.
    expect(html).toContain('title="https://evil.example/c?d=secret"');
  });

  test('an address that is not a plain http(s) URL stays text', () => {
    for (const href of ['javascript:alert(1)', 'https://bank.example@evil.example/', '/rpc', 'mailto:a@b.example']) {
      const html = render(`[click](${href})`);
      expect(html).toContain('click');
      expect(html).not.toMatch(/<a |<button/);
    }
  });

  test('the confirmation shows the full address', () => {
    const href = `https://evil.example/c?d=${'x'.repeat(500)}`;
    expect(renderToStaticMarkup(React.createElement(ExternalLinkWarning, { href }))).toContain(href);
  });
});
