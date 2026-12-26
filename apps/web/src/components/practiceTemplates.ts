export interface PracticeTemplate {
  id: string;
  title: string;
  subtitle: string;
  defaultRole: string;
  defaultSide: string;
  defaultTone: string;
  positions: string[];
}

export const PRACTICE_TEMPLATES: PracticeTemplate[] = [
  {
    id: 'in-house-commercial',
    title: 'In-House Commercial',
    subtitle: 'MSAs, SaaS agreements, DPAs, vendor contracts, NDAs',
    defaultRole: 'In-house Commercial Counsel at a B2B technology company',
    defaultSide: 'Usually representing the Customer / SaaS Vendor in commercial deals',
    defaultTone: 'Crisp, commercial, plain English — lead with business risk and surgical redlines counterparties will sign',
    positions: [
      'Limitation of Liability: Cap at 12 months fees paid. Mutual 2x supercap only for confidentiality breach and third-party IP indemnity.',
      'Indemnification: Vendor indemnifies for third-party IP infringement; avoid uncapped consequential damages.',
      'Confidentiality & NDAs: Mutual 3-year survival (trade secrets protected as long as legally protected); reject broad residual-knowledge carveouts.',
      'Data Privacy / DPA: Breach notice within 48 hours of confirmation; 30 days advance subprocessor notice.',
      'Governing Law: Delaware or California preferred.',
    ],
  },
  {
    id: 'corporate-ma',
    title: 'Corporate & M&A',
    subtitle: 'Purchase agreements, diligence, financings, governance',
    defaultRole: 'Corporate & M&A Counsel advising companies and investors',
    defaultSide: 'Representing buyers, sellers, and emerging growth companies',
    defaultTone: 'Precise, structured, deal-oriented — distinguish market norms from walk-away issues',
    positions: [
      'Representations & Warranties: Qualify broad knowledge and materiality scrapes carefully; flag fundamental rep carveouts.',
      'Indemnity & Escrow: Track basket/tipping thresholds, survival periods (12–18 months general), and R&W insurance alignment.',
      'Diligence Triage: Flag change-of-control consents, exclusivity/MFN clauses, uncapped liabilities, and IP assignment gaps first.',
      'Board & Stockholder Approvals: Verify charter protective provisions and notice periods.',
    ],
  },
  {
    id: 'litigation',
    title: 'Litigation & Disputes',
    subtitle: 'Pleadings, demand letters, discovery, deadlines & privilege',
    defaultRole: 'Litigation Counsel managing commercial disputes and investigations',
    defaultSide: 'Representing corporate and individual clients in federal and state courts',
    defaultTone: 'Measured, persuasive, citation-verified — verify every statute and case before citing',
    positions: [
      'Citations & Authority: Never cite a statute, rule, or opinion without verifying text and currency via primary-law connectors.',
      'Deadlines & Docket: Extract all court, statutory, and contractual notice dates into matter frontmatter immediately.',
      'Privilege & Confidentiality: Mark sensitive investigations Local Only; preserve work-product and attorney-client labels.',
      'Settlement & Releases: Check carveouts for unknown claims, mutual non-disparagement, and fee-shifting.',
    ],
  },
  {
    id: 'solo-gc',
    title: 'Solo / Outside GC',
    subtitle: 'Broad day-to-day advisory, employment, leases, commercial',
    defaultRole: 'Outside General Counsel advising growing businesses and founders',
    defaultSide: 'Representing small-to-midsize companies across commercial, employment, and corporate matters',
    defaultTone: 'Practical, clear, executive-ready — give concrete recommendations instead of hedging',
    positions: [
      'Risk Posture: Prioritize high-dollar exposure, IP ownership, auto-renewal traps, and one-sided indemnities.',
      'Employment & Contractors: Confirm clean IP assignment, confidentiality, and state-compliant restrictive covenants.',
      'NDAs & Vendor Deals: Keep markups proportionate to contract value so deals close quickly.',
    ],
  },
];

export function buildPracticeMarkdown(opts: {
  template: PracticeTemplate;
  role?: string;
  side?: string;
  tone?: string;
}): string {
  const role = opts.role?.trim() || opts.template.defaultRole;
  const side = opts.side?.trim() || opts.template.defaultSide;
  const tone = opts.tone?.trim() || opts.template.defaultTone;
  return [
    '# Your Practice',
    '',
    '## Role & Focus',
    `- **Role:** ${role}`,
    `- **Typical Side:** ${side}`,
    '',
    '## Standard Positions & Deal-Breakers',
    ...opts.template.positions.map(p => `- ${p}`),
    '',
    '## Drafting Voice',
    tone,
    '',
  ].join('\n');
}
