import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import type { OrganizationId } from '@patchplane/domain/ids'

/**
 * Normative Cloudflare Hyperdrive & Neon security defaults (ADR 0011 / S-13 / S-21).
 * Verified mechanically by `tests/architecture/architecture-boundaries.test.ts`.
 */
export const CONTROL_PLANE_HYPERDRIVE_POLICY = {
  caching: {
    disabled: true as const,
  },
  sslmode: 'verify-full' as const,
  useLeastPrivilegeAppRole: true as const,
  forceRowLevelSecurity: true as const,
  transactionScopedSetLocalOnly: true as const,
} as const

export const INTERNAL_WORKER_SUBDOMAIN_POLICY = {
  enabled: false as const,
  previewsEnabled: false as const,
} as const

export const SANDBOXED_ARTIFACT_ORIGIN_POLICY = {
  separateRegistrableDomain: true as const,
  contentDisposition: 'attachment' as const,
  xContentTypeOptions: 'nosniff' as const,
  contentSecurityPolicy: "sandbox; default-src 'none'" as const,
} as const

export const NeonAuditBranchPolicy = Schema.Struct({
  branchRole: Schema.Literals(['protected-default', 'out-of-stack']),
  destroyGuardEnabled: Schema.Literal(true),
  organizationId: Schema.optional(Schema.String),
})
export type NeonAuditBranchPolicy = typeof NeonAuditBranchPolicy.Type

export const defaultAuditBranchPolicy = (
  organizationId?: OrganizationId,
): NeonAuditBranchPolicy =>
  Match.value(organizationId).pipe(
    Match.when(Match.undefined, () => ({
      branchRole: 'protected-default' as const,
      destroyGuardEnabled: true as const,
    })),
    Match.orElse((orgId) => ({
      branchRole: 'protected-default' as const,
      destroyGuardEnabled: true as const,
      organizationId: orgId,
    })),
  )
