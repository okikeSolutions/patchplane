import * as Schema from 'effect/Schema'

const NON_EMPTY_SEGMENT = /^[^:\s]+$/

export const OrganizationId = Schema.String.pipe(
  Schema.check(Schema.isPattern(NON_EMPTY_SEGMENT)),
  Schema.brand('OrganizationId'),
)
export type OrganizationId = typeof OrganizationId.Type

export const InstallationId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[0-9]+$/)),
  Schema.brand('InstallationId'),
)
export type InstallationId = typeof InstallationId.Type

export const RepositoryNodeId = Schema.String.pipe(
  Schema.check(Schema.isPattern(NON_EMPTY_SEGMENT)),
  Schema.brand('RepositoryNodeId'),
)
export type RepositoryNodeId = typeof RepositoryNodeId.Type

export const PullRequestNumber = Schema.Finite.pipe(
  Schema.check(Schema.isInt(), Schema.isGreaterThan(0)),
  Schema.brand('PullRequestNumber'),
)
export type PullRequestNumber = typeof PullRequestNumber.Type

export const AttemptId = Schema.NonEmptyString.pipe(Schema.brand('AttemptId'))
export type AttemptId = typeof AttemptId.Type

export const AuthorizationReceiptId = Schema.NonEmptyString.pipe(
  Schema.brand('AuthorizationReceiptId'),
)
export type AuthorizationReceiptId = typeof AuthorizationReceiptId.Type

export const Sha256Hex = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  Schema.brand('Sha256Hex'),
)
export type Sha256Hex = typeof Sha256Hex.Type

/**
 * Immutable composite entity key for `ChangeRequestEntity` (ADR 0011 / S-14):
 * `${workosOrgId}:${installationId}:${repoNodeId}:${prNumber}`
 */
export const ChangeRequestKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[^:\s]+:[0-9]+:[^:\s]+:[1-9][0-9]*$/)),
  Schema.brand('ChangeRequestKey'),
)
export type ChangeRequestKey = typeof ChangeRequestKey.Type

export const makeChangeRequestKey = (parts: {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly pullRequestNumber: PullRequestNumber
}): ChangeRequestKey =>
  ChangeRequestKey.make(
    `${parts.organizationId}:${parts.installationId}:${parts.repositoryNodeId}:${parts.pullRequestNumber}`,
  )

export const InterfaceSurface = Schema.Literals([
  'web_inbox',
  'github',
  'cli',
  'mcp',
])
export type InterfaceSurface = typeof InterfaceSurface.Type

export const AttemptOutcome = Schema.Literals([
  'passed',
  'failed',
  'tampered',
  'cancelled',
  'incomplete',
])
export type AttemptOutcome = typeof AttemptOutcome.Type

export const HumanAttestedActionCategory = Schema.Literals([
  'requirement_approval',
  'waiver',
  'extension_activation',
  'policy_budget_egress_change',
  'mcp_grant_issuance',
  'derived_check_challenge',
  'check_promotion',
])
export type HumanAttestedActionCategory =
  typeof HumanAttestedActionCategory.Type
