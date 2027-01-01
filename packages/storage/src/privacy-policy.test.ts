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

  test('conflicting keys use the strictest value with a warning, and an open block with a policy key fails closed', () => {
    const conflict = parseDocumentPrivacyPolicy('---\nlocality: standard\nstays_local: true\n---\n');
    expect(conflict.locality).toBe('local_only');
    expect(conflict.warnings).toHaveLength(1);
    expect(conflict.warnings[0]).toContain('Conflicting privacy settings');

    const open = parseDocumentPrivacyPolicy('---\nlocality: standard\nThe block does not close.');
    expect(open.locality).toBe('local_only');
    expect(open.warnings[0]).toContain('no closing');
  });

  test('exact duplicate locality keys in either order use the strictest value and warn', () => {
    for (const [frontmatter, expected] of [
      ['locality: local_only\nlocality: standard', 'local_only'],
      ['locality: standard\nlocality: local_only', 'local_only'],
      ['locality: enterprise_only\nlocality: standard', 'enterprise_only'],
      ['locality: standard\nlocality: enterprise_only', 'enterprise_only'],
      ['locality: local_only\nlocality: enterprise_only', 'local_only'],
      ['locality: enterprise_only\nlocality: local_only', 'local_only'],
      ['locality: standard\nlocality: standard', 'standard'],
      ['locality: local_only\n\tlocality: standard', 'local_only'],
      ['{ locality: local_only, locality: standard }', 'local_only'],
      ['{ locality: local_only, locality: standard } # inline note', 'local_only'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality]).toEqual([frontmatter, expected]);
      expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
      expect(policy.warnings.join(' ')).toContain('Duplicate locality');
    }
  });

  test('duplicate locality with an invalid value in either order fails closed to local_only and warns', () => {
    for (const frontmatter of [
      'locality: secret\nlocality: standard',
      'locality: standard\nlocality: secret',
      'locality:\nlocality: standard',
      'locality:\n  - standard\nlocality: standard',
    ]) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality]).toEqual([frontmatter, 'local_only']);
      expect(policy.warnings.join(' ')).toContain('not valid');
      expect(policy.warnings.join(' ')).toContain('Duplicate locality');
    }
  });

  test('duplicate stays_local keys in either order or mixed spellings use the strictest value and warn', () => {
    for (const [frontmatter, expected] of [
      ['stays_local: true\nstays_local: false', 'local_only'],
      ['stays_local: false\nstays_local: true', 'local_only'],
      ['stays_local: true\nstays-local: false', 'local_only'],
      ['stays-local: false\nstays_local: true', 'local_only'],
      ['staysLocal: yes\nStays_Local: 0', 'local_only'],
      ['Stays_Local: 0\nstaysLocal: yes', 'local_only'],
      ['stays local: on\nstays_local: off', 'local_only'],
      ['stays_local: false\nstays_local: false', null],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality]).toEqual([frontmatter, expected]);
      expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
      expect(policy.warnings.join(' ')).toContain('Duplicate stays_local');
    }
  });

  test('mixed spelling duplicate locality keys in either order use the strictest value and warn', () => {
    for (const [frontmatter, expected] of [
      ['locality: local_only\nLocality: standard', 'local_only'],
      ['Locality: standard\nlocality: local_only', 'local_only'],
      ['LOCALITY: Local Only\nlocality: standard', 'local_only'],
      ['"locality": local_only\n\'Locality\': standard', 'local_only'],
      ['locality: enterprise only\nLocality: standard', 'enterprise_only'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality]).toEqual([frontmatter, expected]);
      expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
      expect(policy.warnings.join(' ')).toContain('Duplicate locality');
    }
  });

  test('locality plus stays_local conflicts warn in both orders and mixed spellings; agreeing pairs stay quiet', () => {
    for (const frontmatter of [
      'locality: standard\nstays_local: true',
      'stays_local: true\nlocality: standard',
      'locality: enterprise_only\nstays_local: true',
      'stays_local: true\nlocality: enterprise_only',
      'locality: local_only\nstays_local: false',
      'stays_local: false\nlocality: local_only',
      'Locality: Standard\nstays-local: yes',
      'staysLocal: no\nlocality: Local Only',
    ]) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality]).toEqual([frontmatter, 'local_only']);
      expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
      expect(policy.warnings.join(' ')).toContain('Conflicting privacy settings');
    }

    // App-written local_only files emit both locality: local_only and stays_local: true — no warning.
    for (const [frontmatter, expected] of [
      ['locality: local_only\nstays_local: true', 'local_only'],
      ['stays_local: true\nlocality: local_only', 'local_only'],
      ['locality: standard\nstays_local: false', 'standard'],
      ['locality: enterprise_only\nstays_local: false', 'enterprise_only'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality, policy.warnings]).toEqual([frontmatter, expected, []]);
    }
  });

  test('single-key files, nested keys, block scalars, and comments produce no duplicate warnings', () => {
    for (const [frontmatter, expected] of [
      ['title: Clean\nlocality: standard', 'standard'],
      ['title: Clean\nlocality: enterprise_only', 'enterprise_only'],
      ['title: Clean\nlocality: local_only', 'local_only'],
      ['title: Clean\nstays_local: true', 'local_only'],
      ['title: Clean\nstays_local: false', null],
      ['# locality: local_only\nlocality: standard', 'standard'],
      ['metadata:\n  locality: local_only\nlocality: standard', 'standard'],
      ['notes: |\n  locality: local_only\n  stays_local: true\nlocality: standard', 'standard'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality, policy.warnings]).toEqual([frontmatter, expected, []]);
    }
  });

  test('duplicate interaction_mode keys use the strictest mode and warn', () => {
    for (const frontmatter of [
      'interaction_mode: advisory\ninteraction_mode: working',
      'interaction_mode: working\ninteraction_mode: advisory',
    ]) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect(policy.interactionMode).toBe('advisory');
      expect(policy.warnings.join(' ')).toContain('Duplicate interaction_mode');
    }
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

    test('a matter with duplicate locality keys stays Local Only in both orders and warns', () => {
      for (const [id, lines] of [
        ['m-local-first', 'locality: local_only\nlocality: standard'],
        ['m-standard-first', 'locality: standard\nlocality: local_only'],
        ['m-mixed', 'locality: local_only\nLocality: standard'],
        ['m-conflict', 'locality: standard\nstays_local: true'],
      ] as const) {
        const workspace = new WorkspaceStore(root);
        workspace.writeText(`matters/${id}/matter.md`, `---\ntitle: ${id}\n${lines}\n---\n`);
        const db = new StateDb(':memory:');
        try {
          db.syncMattersFromWorkspace(workspace);
          expect(db.getMatter(id)?.locality).toBe('local_only');
          const policy = db.policyForMatter(id, 'standard', workspace);
          expect(policy.locality).toBe('local_only');
          expect(policy.warnings?.length).toBeGreaterThanOrEqual(1);
        } finally {
          db.close();
        }
      }
    });
  });
});
