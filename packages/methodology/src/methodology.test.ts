import { describe, expect, test } from 'bun:test';
import { assembleSystemPrompt, getPrimitive, listPrimitiveNames } from './index';

describe('@counsel-os/methodology', () => {
  test('exposes all host-agnostic primitives with zero Claude-specific shell glue', () => {
    const names = listPrimitiveNames();
    expect(names).toEqual(['read', 'research', 'evaluate', 'draft', 'redline', 'remember']);
    for (const name of names) {
      const text = getPrimitive(name)!;
      expect(text).not.toContain('CLAUDE_PLUGIN_ROOT');
      expect(text).not.toContain('python3');
    }
    expect(getPrimitive('nonexistent')).toBeNull();
  });

  test('assembles policy, practice, counterparty, and matter sections cleanly', () => {
    const prompt = assembleSystemPrompt({
      practiceText: 'Standard cap is 12 months.',
      matterText: 'Acme MSA Round 2',
      counterpartyText: 'Acme accepted 24 months previously.',
      policy: { locality: 'local_only', interactionMode: 'advisory', source: 'matter', matterId: 'acme' },
      availableTools: ['workspace_read', 'docx_read'],
    });
    expect(prompt).toContain('`local_only`');
    expect(prompt).toContain('`advisory`');
    expect(prompt).toContain('Standard cap is 12 months.');
    expect(prompt).toContain('Acme accepted 24 months previously.');
    expect(prompt).not.toContain('CLAUDE_PLUGIN_ROOT');
  });
});
