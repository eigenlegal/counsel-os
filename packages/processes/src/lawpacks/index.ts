import type { LawPack } from '../lawpack';
import type { PartnerConnectorPlugin } from '../partner-connector';
import { SYNTHETIC_REFERENCE_LAWPACK, syntheticLocalPartnerPlugin } from '../reference-lawpack';
import { createProcessRegistries } from '../runner';
import { COMMERCIAL_DEAL_LAWPACK } from './commercial-deal';
import { COMPANY_AUDIT_LAWPACK } from './company-audit';
import { PERSONAL_AUDIT_LAWPACK } from './personal-audit';

export {
  COMPANY_AUDIT_LAWPACK,
  CompanyAuditExtractionSchema,
  type CompanyAuditExtraction,
} from './company-audit';
export {
  BASELINE_GUARDRAILS,
  COMMERCIAL_DEAL_LAWPACK,
  CommercialDealExtractionSchema,
  buildGroundedRedlineOps,
  planGroundedRedlines,
  type CommercialDealExtraction,
} from './commercial-deal';
export {
  PERSONAL_AUDIT_LAWPACK,
  PersonalAuditExtractionSchema,
  type PersonalAuditExtraction,
} from './personal-audit';
export {
  dateAmbiguityClockMeta,
  isAmbiguousSlashDate,
  parseDateToIso,
  parseDateWithAmbiguity,
  resolveGroundedDate,
  type ParsedDateResult,
} from './shared';

/**
 * All built-in declarative LawPacks shipped with Counsel OS v2:
 * - `company.audit` -> `audit.company` (Company Vault)
 * - `commercial.deal` -> `deal.commercial` (Company & Client Vaults)
 * - `personal.audit` -> `audit.personal` (Personal Vault)
 * - `synthetic.reference` -> `synthetic.compliance_review` (Reference / Runtime Parity)
 */
export const BUILTIN_LAWPACKS: readonly LawPack[] = [
  COMPANY_AUDIT_LAWPACK,
  COMMERCIAL_DEAL_LAWPACK,
  PERSONAL_AUDIT_LAWPACK,
  SYNTHETIC_REFERENCE_LAWPACK,
];

export const BUILTIN_PARTNER_PLUGINS: readonly PartnerConnectorPlugin[] = [
  syntheticLocalPartnerPlugin,
];

/**
 * Constructs a `LawPackRegistry` + `PartnerConnectorRegistry` pre-loaded with all
 * built-in LawPacks (`audit.company`, `deal.commercial`, `audit.personal`,
 * `synthetic.compliance_review`) and built-in zero-data-custody PartnerConnector plugins.
 */
export function createDefaultProcessRegistries(opts: {
  extraLawPacks?: readonly LawPack[];
  extraPartnerConnectors?: readonly PartnerConnectorPlugin[];
  includeBuiltinPartnerManifests?: boolean;
} = {}) {
  return createProcessRegistries({
    lawPacks: [...BUILTIN_LAWPACKS, ...(opts.extraLawPacks ?? [])],
    partnerConnectors: [...BUILTIN_PARTNER_PLUGINS, ...(opts.extraPartnerConnectors ?? [])],
    includeBuiltinPartnerManifests: opts.includeBuiltinPartnerManifests ?? true,
  });
}
