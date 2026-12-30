import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('OnboardingWizard neutrality and live model selection', () => {
  const source = readFileSync(join(import.meta.dir, 'OnboardingWizard.tsx'), 'utf8');

  test('removes hardcoded stale models and vendor Recommended bias from onboarding cards', () => {
    expect(source).not.toContain('Recommended');
    expect(source).not.toContain('Claude Sonnet 4.5');
    expect(source).not.toContain('Gemini 2.5 Pro');
    expect(source).not.toContain("'gpt-5'");
    expect(source).not.toContain("'claude-sonnet-4-5'");
    expect(source).not.toContain("'gemini-2.5-pro'");
  });

  test('supports live model discovery and custom model ID entry in Step 1', () => {
    expect(source).toContain("'providers.listModels'");
    expect(source).toContain('Custom model ID');
  });
});
