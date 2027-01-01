import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocumentPrivacyPolicy, parseFrontmatter, StateDb, WorkspaceStore } from './index';

describe('H3: privacy frontmatter fails closed', () => {
  const localityOf = (text: string) => parseDocumentPrivacyPolicy(text).locality;

  test('a BOM, CRLF line ends, leading blank lines, or spaces after the fence do not hide the policy', () => {
    for (const text of [
      '\uFEFF---\nstays_local: true\n---\nBody',
      '---\r\nstays_local: true\r\n---\r\nBody',
      '--- \t\nstays_local: true\n---  \nBody',
      '\uFEFF\n---\nlocality: local_only\n---\nBody',
    ]) {
      expect(localityOf(text)).toBe('local_only');
      expect(parseDocumentPrivacyPolicy(text).warnings).toEqual([]);
    }
    expect(parseFrontmatter('\uFEFF---\ntitle: A\n---\nBody').frontmatter['title']).toBe('A');
  });

  test('recognized spellings are normalized without a warning', () => {
    for (const [line, expected] of [
      ['locality: Local Only', 'local_only'],
      ['locality: LOCAL-ONLY', 'local_only'],
      ['locality: enterprise only', 'enterprise_only'],
      ['locality: Standard', 'standard'],
      ['stays-local: "Yes"', 'local_only'],
      ['staysLocal: on', 'local_only'],
      ['stays_local: 1', 'local_only'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${line}\n---\nBody`);
      expect([line, policy.locality, policy.warnings]).toEqual([line, expected, []]);
    }
    expect(localityOf('---\nstays_local: false\n---\n')).toBeNull();
    expect(localityOf('No frontmatter here.')).toBeNull();
  });

  test('a value that is not recognized gives Local Only and a warning that names the value', () => {
    for (const line of ['locality: privileged', 'stays_local: maybe', 'locality:', 'locality: [standard]']) {
      const policy = parseDocumentPrivacyPolicy(`---\n${line}\n---\nBody`);
      expect([line, policy.locality]).toEqual([line, 'local_only']);
      expect(policy.warnings).toHaveLength(1);
      expect(policy.warnings[0]).toContain('not valid');
    }
  });

  test('conflicting keys use the strictest value, and an open block with a policy key fails closed', () => {
    expect(localityOf('---\nlocality: standard\nstays_local: true\n---\n')).toBe('local_only');
    const open = parseDocumentPrivacyPolicy('---\nlocality: standard\nThe block does not close.');
    expect(open.locality).toBe('local_only');
    expect(open.warnings[0]).toContain('no closing');
  });

  describe('matter policy', () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'counsel-privacy-policy-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    test('a matter with a value that is not recognized is Local Only, with the warning', () => {
      const workspace = new WorkspaceStore(root);
      workspace.writeText('matters/m1/matter.md', '\uFEFF---\ntitle: M1\nlocality: confidential\n---\n');
      const db = new StateDb(':memory:');
      try {
        db.syncMattersFromWorkspace(workspace);
        const policy = db.policyForMatter('m1', 'standard', workspace);
        expect(policy.locality).toBe('local_only');
        expect(policy.warnings?.join(' ')).toContain('confidential');
      } finally {
        db.close();
      }
    });
  });
});
