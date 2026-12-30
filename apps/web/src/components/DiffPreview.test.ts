import { describe, expect, test } from 'bun:test';
import { computeLineDiff } from './DiffPreview';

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
});
