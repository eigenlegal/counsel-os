import { z } from 'zod';

/**
 * Matter-level data locality policy, enforced pre-dispatch across BOTH model
 * providers AND external connectors:
 * - `local_only`: loopback local models & local-only tools; zero cloud egress.
 * - `enterprise_only`: local models + firm-configured enterprise clouds (Azure, Bedrock, Vertex).
 * - `standard`: any configured provider and connector.
 */
export const MatterLocality = z.enum(['local_only', 'enterprise_only', 'standard']);
export type MatterLocality = z.infer<typeof MatterLocality>;

/**
 * Per-matter or per-thread interaction posture:
 * - `advisory`: read-only analysis; no writes or artifacts.
 * - `working`: writes matter state & document artifacts; gates Practice/Counterparty updates via approvals.
 * - `supervised`: pauses for approval before external connector calls or artifact writes too.
 */
export const InteractionMode = z.enum(['advisory', 'working', 'supervised']);
export type InteractionMode = z.infer<typeof InteractionMode>;

export const MatterPolicy = z.object({
  locality: MatterLocality.default('standard'),
  interactionMode: InteractionMode.default('working'),
  source: z.enum(['matter', 'workspace', 'default']).default('default'),
  matterId: z.string().optional(),
  /** Policy values that were not valid and failed closed. Show them to the lawyer. */
  warnings: z.array(z.string()).optional(),
});
export type MatterPolicy = z.infer<typeof MatterPolicy>;

export class PrivacyViolationError extends Error {
  readonly code = 'privacy_violation';
  constructor(message: string) {
    super(message);
    this.name = 'PrivacyViolationError';
  }
}
