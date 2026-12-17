import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import {
  AttemptId,
  AuthorizationReceiptId,
  ChangeRequestKey,
  CommandId,
  CommitSha,
  DecisionId,
  GitHubUserId,
  HumanAttestedActionCategory,
  InterfaceSurface,
  McpGrantId,
  OrganizationId,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from './ids.ts'

export const DecisionStatus = Schema.Literals([
  'pending_webauthn',
  'approved',
  'rejected',
  'superseded',
  'expired',
])
export type DecisionStatus = typeof DecisionStatus.Type

export const AttemptStatus = Schema.Literals([
  'pending',
  'running',
  'passed',
  'failed',
  'tampered',
  'cancelled',
  'incomplete',
])
export type AttemptStatus = typeof AttemptStatus.Type

export const RepositoryPermissionLevel = Schema.Literals([
  'none',
  'read',
  'triage',
  'write',
  'maintain',
  'admin',
])
export type RepositoryPermissionLevel = typeof RepositoryPermissionLevel.Type

export const hasWriteOrHigherRepoPermission = (
  level: RepositoryPermissionLevel,
): boolean =>
  Match.value(level).pipe(
    Match.whenOr('write', 'maintain', 'admin', () => true),
    Match.whenOr('none', 'read', 'triage', () => false),
    Match.exhaustive,
  )

/**
 * Normative allowlist of non-acceptance configuration keys editable under a
 * delegated MCP grant (ADR 0011 / S-05). Approval policies, budget ceilings,
 * sandbox egress allowlists, extension activation, and acceptance requirements
 * are strictly forbidden from delegated MCP updates.
 */
export const DelegatedMcpAllowedConfigKey = Schema.Literals([
  'report_verbosity',
  'notification_channel',
  'log_retention_days',
])
export type DelegatedMcpAllowedConfigKey =
  typeof DelegatedMcpAllowedConfigKey.Type

const ALLOWED_MCP_CONFIG_KEY_SET: ReadonlySet<string> = new Set([
  'report_verbosity',
  'notification_channel',
  'log_retention_days',
])

export const isAllowedDelegatedMcpConfigKey = (key: string): boolean =>
  ALLOWED_MCP_CONFIG_KEY_SET.has(key)

export const CommandActionKind = Schema.Literals([
  'requirement_approval',
  'waiver',
  'extension_activation',
  'policy_budget_egress_change',
  'mcp_grant_issuance',
  'derived_check_challenge',
  'check_promotion',
  'delegated_config_update',
  'start_verification_attempt',
])
export type CommandActionKind = typeof CommandActionKind.Type

const isHumanAttestedSchema = Schema.is(HumanAttestedActionCategory)

export const isHumanAttestedAction = (
  kind: CommandActionKind,
): kind is HumanAttestedActionCategory => isHumanAttestedSchema(kind)

export const ActorPrincipal = Schema.Struct({
  userId: UserId,
  organizationId: OrganizationId,
  surface: InterfaceSurface,
  githubUserId: Schema.optional(GitHubUserId),
  oauthClientId: Schema.optional(Schema.NonEmptyString),
  mcpGrantId: Schema.optional(McpGrantId),
})
export type ActorPrincipal = typeof ActorPrincipal.Type

/**
 * Edge-persisted command record stored in PostgreSQL and referenced solely by
 * `commandId` inside `ChangeRequestEntity` RPC envelopes (ADR 0011 / S-06).
 */
export const StoredCommandRecord = Schema.Struct({
  commandId: CommandId,
  decisionId: DecisionId,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  actionKind: CommandActionKind,
  actor: ActorPrincipal,
  expectedDecisionVersion: Schema.Int,
  proposalVersionDigest: Sha256Hex,
  configKey: Schema.optional(Schema.NonEmptyString),
  permissionLevel: RepositoryPermissionLevel,
  permissionVerifiedAtMs: Schema.Finite,
  createdAtMs: Schema.Finite,
})
export type StoredCommandRecord = typeof StoredCommandRecord.Type

export const WebAuthnChallengeRecord = Schema.Struct({
  challengeId: WebAuthnChallengeId,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  commandId: CommandId,
  actorUserId: UserId,
  rpId: Schema.NonEmptyString,
  expectedDigest: Sha256Hex,
  expiresAtMs: Schema.Finite,
  consumedAtMs: Schema.optional(Schema.Finite),
})
export type WebAuthnChallengeRecord = typeof WebAuthnChallengeRecord.Type

export const WebAuthnAssertionProof = Schema.Struct({
  challengeId: WebAuthnChallengeId,
  credentialId: WebAuthnCredentialId,
  rpId: Schema.NonEmptyString,
  userVerified: Schema.Boolean,
  signCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  presentedDigest: Sha256Hex,
})
export type WebAuthnAssertionProof = typeof WebAuthnAssertionProof.Type

export const McpDelegatedGrantRecord = Schema.Struct({
  grantId: McpGrantId,
  organizationId: OrganizationId,
  repositoryNodeId: RepositoryNodeId,
  changeRequestKey: ChangeRequestKey,
  grantedByUserId: UserId,
  oauthClientId: Schema.NonEmptyString,
  tokenId: Schema.NonEmptyString,
  allowedKeys: Schema.Array(DelegatedMcpAllowedConfigKey),
  maxCalls: Schema.Int.check(Schema.isGreaterThan(0)),
  usedCalls: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  expiresAtMs: Schema.Finite,
  idleExpiresAtMs: Schema.Finite,
  revokedAtMs: Schema.optional(Schema.Finite),
})
export type McpDelegatedGrantRecord = typeof McpDelegatedGrantRecord.Type

export const AuthorizationReceipt = Schema.Struct({
  receiptId: AuthorizationReceiptId,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  commandId: CommandId,
  actionKind: CommandActionKind,
  actorUserId: UserId,
  surface: InterfaceSurface,
  decisionVersion: Schema.Int,
  verifiedPermission: RepositoryPermissionLevel,
  verifiedPermissionAtMs: Schema.Finite,
  webauthnChallengeId: Schema.optional(WebAuthnChallengeId),
  committedAtMs: Schema.Finite,
})
export type AuthorizationReceipt = typeof AuthorizationReceipt.Type

export const ActiveAttemptSummary = Schema.Struct({
  attemptId: AttemptId,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  headSha: CommitSha,
  tarballSha256: Sha256Hex,
  status: AttemptStatus,
})
export type ActiveAttemptSummary = typeof ActiveAttemptSummary.Type

export const PendingDecisionSummary = Schema.Struct({
  decisionId: DecisionId,
  commandId: CommandId,
  actionKind: CommandActionKind,
  status: DecisionStatus,
  proposalVersionDigest: Sha256Hex,
  initiatedBySurface: InterfaceSurface,
})
export type PendingDecisionSummary = typeof PendingDecisionSummary.Type

export const ChangeRequestSnapshot = Schema.Struct({
  changeRequestKey: ChangeRequestKey,
  organizationId: OrganizationId,
  decisionVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  activeAttempt: Schema.optional(ActiveAttemptSummary),
  pendingDecisions: Schema.Array(PendingDecisionSummary),
})
export type ChangeRequestSnapshot = typeof ChangeRequestSnapshot.Type

export const InboxEventType = Schema.Literals([
  'decision_pending',
  'decision_committed',
  'attempt_started',
  'attempt_finished',
])
export type InboxEventType = typeof InboxEventType.Type

export const InboxEvent = Schema.Struct({
  inboxVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  organizationId: OrganizationId,
  repositoryNodeId: RepositoryNodeId,
  changeRequestKey: ChangeRequestKey,
  decisionVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  eventType: InboxEventType,
  emittedAtMs: Schema.Finite,
})
export type InboxEvent = typeof InboxEvent.Type

export const InboxRevocationReason = Schema.Literals([
  'session_expired',
  'github_member_revoked',
  'permission_ttl_expired',
])
export type InboxRevocationReason = typeof InboxRevocationReason.Type

export const LIVE_PERMISSION_MAX_AGE_MS = 30_000
export const WEBAUTHN_CHALLENGE_MAX_TTL_MS = 120_000
