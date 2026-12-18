import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'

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

const POSTGRES_INT32_MAX = 2_147_483_647

export const PullRequestNumber = Schema.Finite.pipe(
  Schema.check(
    Schema.isInt(),
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(POSTGRES_INT32_MAX),
  ),
  Schema.brand('PullRequestNumber'),
)
export type PullRequestNumber = typeof PullRequestNumber.Type

export const UserId = Schema.NonEmptyString.pipe(Schema.brand('UserId'))
export type UserId = typeof UserId.Type

export const GitHubUserId = Schema.Finite.pipe(
  Schema.check(
    Schema.isInt(),
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  Schema.brand('GitHubUserId'),
)
export type GitHubUserId = typeof GitHubUserId.Type

export const CommandId = Schema.NonEmptyString.pipe(Schema.brand('CommandId'))
export type CommandId = typeof CommandId.Type

export const DecisionId = Schema.NonEmptyString.pipe(Schema.brand('DecisionId'))
export type DecisionId = typeof DecisionId.Type

export const AttemptId = Schema.NonEmptyString.pipe(Schema.brand('AttemptId'))
export type AttemptId = typeof AttemptId.Type

export const AuthorizationReceiptId = Schema.NonEmptyString.pipe(
  Schema.brand('AuthorizationReceiptId'),
)
export type AuthorizationReceiptId = typeof AuthorizationReceiptId.Type

export const WebAuthnChallengeId = Schema.NonEmptyString.pipe(
  Schema.brand('WebAuthnChallengeId'),
)
export type WebAuthnChallengeId = typeof WebAuthnChallengeId.Type

export const WebAuthnCredentialId = Schema.NonEmptyString.pipe(
  Schema.brand('WebAuthnCredentialId'),
)
export type WebAuthnCredentialId = typeof WebAuthnCredentialId.Type

export const McpGrantId = Schema.NonEmptyString.pipe(Schema.brand('McpGrantId'))
export type McpGrantId = typeof McpGrantId.Type

export const DerivedCheckSetId = Schema.NonEmptyString.pipe(
  Schema.brand('DerivedCheckSetId'),
)
export type DerivedCheckSetId = typeof DerivedCheckSetId.Type

export const CheckIntentId = Schema.NonEmptyString.pipe(
  Schema.brand('CheckIntentId'),
)
export type CheckIntentId = typeof CheckIntentId.Type

export const ChallengeId = Schema.NonEmptyString.pipe(
  Schema.brand('ChallengeId'),
)
export type ChallengeId = typeof ChallengeId.Type

export const BudgetReservationId = Schema.NonEmptyString.pipe(
  Schema.brand('BudgetReservationId'),
)
export type BudgetReservationId = typeof BudgetReservationId.Type

export const ArtifactId = Schema.NonEmptyString.pipe(Schema.brand('ArtifactId'))
export type ArtifactId = typeof ArtifactId.Type

export const PatchReportId = Schema.NonEmptyString.pipe(
  Schema.brand('PatchReportId'),
)
export type PatchReportId = typeof PatchReportId.Type

export const SandboxId = Schema.NonEmptyString.pipe(Schema.brand('SandboxId'))
export type SandboxId = typeof SandboxId.Type

export const VirtualKeyId = Schema.NonEmptyString.pipe(
  Schema.brand('VirtualKeyId'),
)
export type VirtualKeyId = typeof VirtualKeyId.Type

export const DeviceDispatchId = Schema.NonEmptyString.pipe(
  Schema.brand('DeviceDispatchId'),
)
export type DeviceDispatchId = typeof DeviceDispatchId.Type

export const RedemptionNonceId = Schema.NonEmptyString.pipe(
  Schema.brand('RedemptionNonceId'),
)
export type RedemptionNonceId = typeof RedemptionNonceId.Type

export const QueueEntryId = Schema.NonEmptyString.pipe(
  Schema.brand('QueueEntryId'),
)
export type QueueEntryId = typeof QueueEntryId.Type

export const CommitSha = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  Schema.brand('CommitSha'),
)
export type CommitSha = typeof CommitSha.Type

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

export interface ChangeRequestKeyParts {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly pullRequestNumber: PullRequestNumber
}

export const makeChangeRequestKey = (
  parts: ChangeRequestKeyParts,
): ChangeRequestKey =>
  ChangeRequestKey.make(
    `${parts.organizationId}:${parts.installationId}:${parts.repositoryNodeId}:${parts.pullRequestNumber}`,
  )

const decodeChangeRequestKeyOption =
  Schema.decodeUnknownOption(ChangeRequestKey)
const decodeOrgIdOption = Schema.decodeUnknownOption(OrganizationId)
const decodeInstallIdOption = Schema.decodeUnknownOption(InstallationId)
const decodeRepoNodeIdOption = Schema.decodeUnknownOption(RepositoryNodeId)
const decodePrNumberOption = Schema.decodeUnknownOption(PullRequestNumber)

export const parseChangeRequestKey = (
  raw: string,
): Option.Option<ChangeRequestKeyParts> =>
  decodeChangeRequestKeyOption(raw).pipe(
    Option.map(Str.split(':')),
    Option.filter((parts) => parts.length === 4),
    Option.flatMap(([orgRaw, installRaw, repoRaw, prRaw]) =>
      Option.all({
        organizationId: decodeOrgIdOption(orgRaw),
        installationId: decodeInstallIdOption(installRaw),
        repositoryNodeId: decodeRepoNodeIdOption(repoRaw),
        pullRequestNumber: decodePrNumberOption(Number(prRaw)).pipe(
          Option.filter((num) => prRaw === String(num)),
        ),
      }),
    ),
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
