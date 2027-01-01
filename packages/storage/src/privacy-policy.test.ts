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

  test('apostrophes, inch marks, open brackets, list items, continuation lines, tagged/anchored block scalars, flow maps, explicit keys, and merges cannot hide duplicate privacy keys (both orders)', () => {
    const prefixes = [
      ["apostrophe in plain scalar", "title: Globex's NDA"],
      ["inch mark in plain scalar", 'title: 5" pipe supply'],
      ["open bracket in plain scalar", 'title: NDA [draft'],
      ["open brace in plain scalar", 'title: NDA {draft'],
      ["indented list item with apostrophe", "items:\n  - Acme's"],
      ["same-indent list item with apostrophe", "items:\n- Acme's"],
      ["continuation line with apostrophe", "title:\n  Bob's deal"],
      ["multiline plain scalar with apostrophe", "title: Acme\n  Bob's deal"],
      ["tagged block scalar with apostrophe and bracket", "note: !!str |\n  Acme's [draft\n  5\" pipe"],
      ["anchored block scalar with apostrophe and bracket", "note: &a |\n  Acme's [draft\n  5\" pipe"],
      ["tagged+anchored folded scalar", "note: &a !!str >-\n  Acme's {draft"],
      ["nested block scalar with unclosed quote", 'meta:\n  note: |\n    "unclosed in nested block'],
      ["flow sequence value with apostrophe", "tags: [Acme's]"],
      ["nested flow map value with apostrophe", "meta: {owner: Acme's}"],
    ] as const;

    for (const [label, prefix] of prefixes) {
      for (const [order, dup] of [
        ['local_only first', 'locality: local_only\nlocality: standard'],
        ['standard first', 'locality: standard\nlocality: local_only'],
      ] as const) {
        const policy = parseDocumentPrivacyPolicy(`---\n${prefix}\n${dup}\n---\nBody`);
        expect([label, order, policy.locality]).toEqual([label, order, 'local_only']);
        expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
        expect(policy.warnings.join(' ')).toContain('Duplicate locality');
      }

      for (const [order, dup] of [
        ['true first', 'stays_local: true\nstays_local: false'],
        ['false first', 'stays_local: false\nstays_local: true'],
      ] as const) {
        const policy = parseDocumentPrivacyPolicy(`---\n${prefix}\n${dup}\n---\nBody`);
        expect([label, order, policy.locality]).toEqual([label, order, 'local_only']);
        expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
        expect(policy.warnings.join(' ')).toContain('Duplicate stays_local');
      }

      for (const [order, dup] of [
        ['advisory first', 'interaction_mode: advisory\ninteraction_mode: working'],
        ['working first', 'interaction_mode: working\ninteraction_mode: advisory'],
      ] as const) {
        const policy = parseDocumentPrivacyPolicy(`---\n${prefix}\n${dup}\n---\nBody`);
        expect([label, order, policy.interactionMode]).toEqual([label, order, 'advisory']);
        expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
        expect(policy.warnings.join(' ')).toContain('Duplicate interaction_mode');
      }
    }

    const advancedLocalityCases: ReadonlyArray<readonly [string, string]> = [
      ['flow map with apostrophe (local first)', "{title: Acme's, locality: local_only, locality: standard}"],
      ['flow map with apostrophe (standard first)', "{title: Acme's, locality: standard, locality: local_only}"],
      ['flow map with inch mark (local first)', '{title: 5" pipe, locality: local_only, locality: standard}'],
      ['flow map with inch mark (standard first)', '{title: 5" pipe, locality: standard, locality: local_only}'],
      ['anchored flow map (local first)', '&a {locality: local_only, locality: standard}'],
      ['anchored flow map (standard first)', '&a {locality: standard, locality: local_only}'],
      ['tagged flow map with apostrophe', "!!map {title: Acme's, locality: local_only, locality: standard}"],
      ['explicit keys (local first)', '? locality\n: local_only\n? locality\n: standard'],
      ['explicit keys (standard first)', '? locality\n: standard\n? locality\n: local_only'],
      ['explicit then normal key', '? locality\n: local_only\nlocality: standard'],
      ['normal then explicit key', 'locality: standard\n? locality\n: local_only'],
      ['merge supplying local_only above standard', 'base: &b\n  locality: local_only\n<<: *b\nlocality: standard'],
      ['merge supplying local_only below standard', 'base: &b\n  locality: local_only\nlocality: standard\n<<: *b'],
      ['merge sequence [*b, *a] (standard then local)', 'a: &a\n  locality: local_only\nb: &b\n  locality: standard\n<<: [*b, *a]'],
      ['merge sequence [*a, *b] (local then standard)', 'a: &a\n  locality: local_only\nb: &b\n  locality: standard\n<<: [*a, *b]'],
      ['merge with duplicate inside block anchor', 'base: &b\n  locality: local_only\n  locality: standard\n<<: *b'],
      ['merge with duplicate inside flow anchor', 'base: &b { locality: local_only, locality: standard }\n<<: *b'],
      ['merge supplying stays_local conflict', 'base: &b\n  stays_local: true\n<<: *b\nlocality: standard'],
      ['inline merge above standard', '<<: { locality: local_only }\nlocality: standard'],
      ['inline merge below standard', 'locality: standard\n<<: { locality: local_only }'],
      ['flow root merge anchor (merge first)', '{ a: &a { locality: local_only }, <<: *a, locality: standard }'],
      ['flow root merge anchor (standard first)', '{ a: &a { locality: local_only }, locality: standard, <<: *a }'],
      ['alias value local_only first', 'x: &x local_only\nlocality: *x\nlocality: standard'],
      ['alias value standard first', 'x: &x local_only\nlocality: standard\nlocality: *x'],
      ['backstop: unclosed quote spanning policy lines', 'title: "unclosed\nlocality: local_only\nlocality: standard"'],
      ['backstop: unclosed flow map with policy lines', '{title: "unclosed, locality: local_only, locality: standard }'],
      ['backstop: unresolved merge alongside standard locality', '<<: *missing\nlocality: standard'],
      ['explicit block-scalar key above standard', '? |-\n  locality\n: local_only\nlocality: standard'],
      ['flow explicit key above standard', '{? locality : local_only, locality: standard}'],
      ['unicode-escaped key after unclosed quote', 'title: "unclosed\n"\\u006cocality": local_only\nlocality: standard'],
    ];

    for (const [label, fm] of advancedLocalityCases) {
      const policy = parseDocumentPrivacyPolicy(`---\n${fm}\n---\nBody`);
      expect([label, policy.locality]).toEqual([label, 'local_only']);
      expect([label, policy.warnings.length > 0]).toEqual([label, true]);
    }
  });

  test('malformed YAML frontmatter (no space after colon, prose before indented key, multi-document `...`) never resolves looser than raw line parsing and warns', () => {
    for (const [label, fm, expectedLocality, expectedMode] of [
      ['title + locality:local_only', 'title: Synthetic\nlocality:local_only', 'local_only', null],
      ['standalone locality:local_only', 'locality:local_only', 'local_only', null],
      ['title + stays_local:true', 'title: Synthetic\nstays_local:true', 'local_only', null],
      ['standalone stays_local:true', 'stays_local:true', 'local_only', null],
      ['locality:enterprise_only', 'locality:enterprise_only', 'enterprise_only', null],
      ['title + locality:enterprise_only', 'title: Synthetic\nlocality:enterprise_only', 'enterprise_only', null],
      ['interaction_mode:advisory', 'interaction_mode:advisory', null, 'advisory'],
      ['title + interaction_mode:advisory', 'title: Synthetic\ninteraction_mode:advisory', null, 'advisory'],
      ['stays_local:true above locality: standard', 'stays_local:true\nlocality: standard', 'local_only', null],
      ['locality: standard above stays_local:true', 'locality: standard\nstays_local:true', 'local_only', null],
      ['indented policy line below non-mapping line', 'My practice\n  locality: local_only', 'local_only', null],
      ['multi-doc ... with local_only second', 'locality: standard\n...\nlocality: local_only', 'local_only', null],
      ['multi-doc ... with local_only first', 'locality: local_only\n...\nlocality: standard', 'local_only', null],
      ['duplicate no-space locality (local first)', 'locality:local_only\nlocality:standard', 'local_only', null],
      ['duplicate no-space locality (standard first)', 'locality:standard\nlocality:local_only', 'local_only', null],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${fm}\n---\nBody`);
      expect([label, policy.locality, policy.interactionMode]).toEqual([label, expectedLocality, expectedMode]);
      expect([label, policy.warnings.length > 0]).toEqual([label, true]);
    }
  });

  test('JSON-style flow-map frontmatter with quoted keys, no space after colon, and trailing # comments is enforced (and duplicates warn)', () => {
    for (const [label, fm, expectedLocality, expectedMode] of [
      ['"locality":"local_only" # private', '{\n  "title":"NDA",\n  "locality":"local_only" # private\n}', 'local_only', null],
      ['"stays_local":true # x', '{\n  "title":"NDA",\n  "stays_local":true # x\n}', 'local_only', null],
      ['"locality":"enterprise_only" # x', '{\n  "title":"NDA",\n  "locality":"enterprise_only" # x\n}', 'enterprise_only', null],
      ['"interaction_mode":"advisory" # x', '{\n  "title":"NDA",\n  "interaction_mode":"advisory" # x\n}', null, 'advisory'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${fm}\n---\nBody`);
      expect([label, policy.locality, policy.interactionMode, policy.warnings]).toEqual([
        label,
        expectedLocality,
        expectedMode,
        [],
      ]);
    }

    for (const [label, fm] of [
      [
        'duplicate quoted flow-map + comment (local first)',
        '{\n  "title":"NDA",\n  "locality":"local_only" # private\n  ,\n  "locality":"standard" # override\n}',
      ],
      [
        'duplicate quoted flow-map + comment (standard first)',
        '{\n  "title":"NDA",\n  "locality":"standard" # override\n  ,\n  "locality":"local_only" # private\n}',
      ],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${fm}\n---\nBody`);
      expect([label, policy.locality]).toEqual([label, 'local_only']);
      expect(policy.warnings.join(' ')).toContain('Duplicate locality');
    }

    // Whole-document backstop / anomaly guard for exotic JSON-style flow-map aliases without spaces after colons.
    const aliasLoc = parseDocumentPrivacyPolicy('---\n{"a":&x "local_only", "locality":*x}\n---\nBody');
    expect(aliasLoc.locality).toBe('local_only');
    expect(aliasLoc.warnings.length).toBeGreaterThanOrEqual(1);

    const aliasMode = parseDocumentPrivacyPolicy('---\n{"a":&x "advisory", "interaction_mode":*x}\n---\nBody');
    expect(aliasMode.interactionMode).toBe('advisory');
    expect(aliasMode.warnings.length).toBeGreaterThanOrEqual(1);
  });

  test('malformed frontmatter with a 2,000-space line does not trigger catastrophic regex backtracking', () => {
    const inputs = [
      `---\n${' '.repeat(2000)}\nlocality:local_only\n---\nBody`,
      `---\n${' '.repeat(2000)}: x\nlocality:local_only\n---\nBody`,
      `---\na${' '.repeat(2000)}\nlocality:local_only\n---\nBody`,
    ];
    const start = performance.now();
    for (const doc of inputs) {
      const policy = parseDocumentPrivacyPolicy(doc);
      expect(policy.locality).toBe('local_only');
      expect(policy.warnings.length).toBeGreaterThanOrEqual(1);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(250);
  });

  test('single-key files with apostrophes, inch marks, brackets, tags/anchors, explicit keys, or clean merges emit no warnings', () => {
    for (const [frontmatter, expected] of [
      ["title: Globex's NDA\nlocality: standard", 'standard'],
      ['title: 5" pipe supply\nlocality: standard', 'standard'],
      ['title: NDA [draft\nlocality: standard', 'standard'],
      ['title: NDA {draft\nlocality: standard', 'standard'],
      ["items:\n  - Acme's\nlocality: standard", 'standard'],
      ["title:\n  Bob's deal\nlocality: standard", 'standard'],
      ["note: !!str |\n  locality: local_only\n  Acme's [draft\nlocality: standard", 'standard'],
      ["note: &a |\n  locality: local_only\n  Acme's\nlocality: standard", 'standard'],
      ["{title: Acme's, meta: {locality: local_only}, locality: standard}", 'standard'],
      ['? locality\n: standard', 'standard'],
      ['base: &b\n  locality: local_only\n<<: *b', 'local_only'],
      ["a: &a\n  title: Acme's\n<<: *a\nlocality: standard", 'standard'],
    ] as const) {
      const policy = parseDocumentPrivacyPolicy(`---\n${frontmatter}\n---\nBody`);
      expect([frontmatter, policy.locality, policy.warnings]).toEqual([frontmatter, expected, []]);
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
