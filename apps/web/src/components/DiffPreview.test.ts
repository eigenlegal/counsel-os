import { describe, expect, test } from 'bun:test';
import { buildVisibleDiffRows, computeLineDiff } from './DiffPreview';

describe('computeLineDiff', () => {
  test('computes clean additions, deletions, and unchanged context lines', () => {
    const before = ['# Your Practice', '- Old rule', 'Keep me'].join('\n');
    const after = ['---', 'stays_local: true', '---', '# Your Practice', '- New rule', 'Keep me'].join('\n');
    const diff = computeLineDiff(before, after);
    expect(diff.some(d => d.kind === 'add' && d.text === 'stays_local: true')).toBe(true);
    expect(diff.some(d => d.kind === 'del' && d.text === '- Old rule')).toBe(true);
    expect(diff.some(d => d.kind === 'add' && d.text === '- New rule')).toBe(true);
    expect(diff.some(d => d.kind === 'ctx' && d.text === 'Keep me')).toBe(true);
  });

  test('F6: buildVisibleDiffRows reports hiddenCount when truncated and exposes all lines when expanded', () => {
    const before = '# Playbook';
    const after = ['# Playbook', ...Array.from({ length: 300 }, (_, i) => `- Rule ${i + 1}`)].join('\n');
    const diff = computeLineDiff(before, after);

    const collapsed = buildVisibleDiffRows(diff, 240, false);
    expect(collapsed.rows).toHaveLength(240);
    expect(collapsed.totalCount).toBe(301);
    expect(collapsed.hiddenCount).toBe(61);

    const expanded = buildVisibleDiffRows(diff, 240, true);
    expect(expanded.rows).toHaveLength(301);
    expect(expanded.hiddenCount).toBe(0);
  });
});
