import React, { useMemo } from 'react';

export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  text: string;
}

/**
 * Bounded LCS line diff suitable for Markdown documents like `practice/practice.md`.
 * Keeps rendering crisp and fast even on large playbooks.
 */
export function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');

  // Guard against huge quadratic DP on abnormally long files
  if (a.length * b.length > 250_000) {
    return [
      ...a.map(text => ({ kind: 'del' as const, text })),
      ...b.map(text => ({ kind: 'add' as const, text })),
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'ctx', text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'del', text: a[i]! });
      i++;
    } else {
      out.push({ kind: 'add', text: b[j]! });
      j++;
    }
  }
  while (i < m) out.push({ kind: 'del', text: a[i++]! });
  while (j < n) out.push({ kind: 'add', text: b[j++]! });
  return out;
}

export function LineDiffPreview({
  beforeText,
  afterText,
  maxLines = 240,
}: {
  beforeText: string;
  afterText: string;
  maxLines?: number;
}) {
  const lines = useMemo(() => computeLineDiff(beforeText, afterText), [beforeText, afterText]);
  const addedCount = lines.filter(l => l.kind === 'add').length;
  const removedCount = lines.filter(l => l.kind === 'del').length;

  // Collapse long unchanged context runs (show 2 context lines around each change)
  const visible = useMemo(() => {
    const changedIdx = new Set<number>();
    lines.forEach((l, idx) => {
      if (l.kind !== 'ctx') {
        for (let k = Math.max(0, idx - 2); k <= Math.min(lines.length - 1, idx + 2); k++) {
          changedIdx.add(k);
        }
      }
    });
    if (changedIdx.size === 0) return lines.slice(0, 20).map((l, idx) => ({ ...l, key: `c-${idx}`, ellipsis: false }));
    const res: Array<{ kind: DiffLine['kind']; text: string; key: string; ellipsis?: boolean }> = [];
    let skipped = false;
    lines.forEach((l, idx) => {
      if (changedIdx.has(idx)) {
        if (skipped) {
          res.push({ kind: 'ctx', text: '…', key: `gap-${idx}`, ellipsis: true });
          skipped = false;
        }
        res.push({ ...l, key: `l-${idx}` });
      } else {
        skipped = true;
      }
    });
    return res.slice(0, maxLines);
  }, [lines, maxLines]);

  return (
    <div className="diff-preview" aria-label="Proposed changes diff">
      <div className="diff-preview-bar">
        <span className="diff-stat-add">+{addedCount} added</span>
        <span className="diff-stat-del">−{removedCount} removed</span>
      </div>
      <div className="diff-preview-body">
        {visible.map(row => (
          <div
            key={row.key}
            className={
              row.ellipsis
                ? 'diff-line diff-line-gap'
                : row.kind === 'add'
                  ? 'diff-line diff-line-add'
                  : row.kind === 'del'
                    ? 'diff-line diff-line-del'
                    : 'diff-line diff-line-ctx'
            }
          >
            <span className="diff-gutter" aria-hidden="true">
              {row.ellipsis ? ' ' : row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}
            </span>
            <span className="diff-text">{row.text || ' '}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
