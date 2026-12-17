import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import type {
  ActiveAttemptSummary,
  AuthorizationReceipt,
  ChangeRequestSnapshot,
  DecisionStatus,
  InboxEvent,
  InboxEventType,
  InboxRevocationReason,
  McpDelegatedGrantRecord,
  RepositoryPermissionLevel,
  StoredCommandRecord,
  WebAuthnAssertionProof,
  WebAuthnChallengeRecord,
} from '@patchplane/domain/authority'
import type {
  ActiveAttemptConflictError,
  AuthorizationDeniedError,
  CommandNotFoundError,
  StaleVersionConflictError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import type {
  AttemptId,
  AuthorizationReceiptId,
  ChangeRequestKey,
  CommandId,
  CommitSha,
  InterfaceSurface,
  McpGrantId,
  OrganizationId,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'

export interface RepoPermissionCheckResult {
  readonly permission: RepositoryPermissionLevel
  readonly verifiedAtMs: number
}

export interface StoredWebAuthnCredential {
  readonly credentialId: WebAuthnCredentialId
  readonly organizationId: OrganizationId
  readonly userId: UserId
  readonly rpId: string
  readonly publicKey: Uint8Array
  readonly signCount: number
}

export interface RecordPendingDecisionInput {
  readonly organizationId: OrganizationId
  readonly command: StoredCommandRecord
}

export interface RecordPendingDecisionResult {
  readonly decisionVersion: number
  readonly status: DecisionStatus
}

export interface CommitAuthorizedDecisionInput {
  readonly organizationId: OrganizationId
  readonly command: StoredCommandRecord
  readonly confirmingActorUserId: UserId
  readonly receiptSurface: InterfaceSurface
  readonly receiptId: AuthorizationReceiptId
  readonly verifiedPermission: RepositoryPermissionLevel
  readonly verifiedPermissionAtMs: number
  readonly livePermissionMaxAgeMs: number
  readonly committedAtMs: number
  readonly requirePendingWebAuthn?: boolean
  readonly webauthnChallengeId?: WebAuthnChallengeId
  readonly webauthnCredentialId?: WebAuthnCredentialId
  readonly expectedSignCount?: number
  readonly nextSignCount?: number
  readonly consumeMcpGrantId?: McpGrantId
}

export interface CommitAuthorizedDecisionResult {
  readonly decisionVersion: number
  readonly status: DecisionStatus
  readonly receipt: AuthorizationReceipt
}

export interface ClaimActiveAttemptInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly commandId: CommandId
  readonly commandSurface: InterfaceSurface
  readonly attemptId: AttemptId
  readonly headSha: CommitSha
  readonly tarballSha256: Sha256Hex
}

export interface ClaimActiveAttemptResult {
  readonly attempt: ActiveAttemptSummary
  readonly decisionVersion: number
}

export interface PublishInboxEventInput {
  readonly organizationId: OrganizationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly changeRequestKey: ChangeRequestKey
  readonly decisionVersion: number
  readonly attemptGeneration?: number
  readonly eventType: InboxEventType
  readonly emittedAtMs: number
}

export interface InboxEventsSlice {
  readonly inboxVersion: number
  readonly events: ReadonlyArray<InboxEvent>
}

export interface AuthorityStoreShape {
  readonly getCommand: (input: {
    readonly organizationId: OrganizationId
    readonly commandId: CommandId
  }) => Effect.Effect<
    Option.Option<StoredCommandRecord>,
    StoragePersistenceError
  >

  readonly checkLiveRepoPermission: (input: {
    readonly organizationId: OrganizationId
    readonly repositoryNodeId: RepositoryNodeId
    readonly userId: UserId
  }) => Effect.Effect<RepoPermissionCheckResult, StoragePersistenceError>

  readonly hasFreshOrgPermission: (input: {
    readonly organizationId: OrganizationId
    readonly userId: UserId
    readonly nowMs: number
    readonly maxAgeMs: number
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly getWebAuthnChallenge: (input: {
    readonly organizationId: OrganizationId
    readonly challengeId: WebAuthnChallengeId
  }) => Effect.Effect<
    Option.Option<WebAuthnChallengeRecord>,
    StoragePersistenceError
  >

  readonly getWebAuthnProofForChallenge: (input: {
    readonly organizationId: OrganizationId
    readonly challengeId: WebAuthnChallengeId
  }) => Effect.Effect<
    Option.Option<WebAuthnAssertionProof>,
    StoragePersistenceError
  >

  readonly getWebAuthnCredential: (input: {
    readonly organizationId: OrganizationId
    readonly userId: UserId
    readonly credentialId: WebAuthnCredentialId
  }) => Effect.Effect<
    Option.Option<StoredWebAuthnCredential>,
    StoragePersistenceError
  >

  readonly registerWebAuthnCredential: (input: {
    readonly credential: StoredWebAuthnCredential
    readonly createdAtMs: number
  }) => Effect.Effect<void, StoragePersistenceError>

  readonly recordVerifiedWebAuthnProof: (input: {
    readonly organizationId: OrganizationId
    readonly proof: WebAuthnAssertionProof
  }) => Effect.Effect<void, AuthorizationDeniedError | StoragePersistenceError>

  readonly getMcpGrant: (input: {
    readonly organizationId: OrganizationId
    readonly grantId: McpGrantId
  }) => Effect.Effect<
    Option.Option<McpDelegatedGrantRecord>,
    StoragePersistenceError
  >

  readonly recordPendingDecision: (
    input: RecordPendingDecisionInput,
  ) => Effect.Effect<
    RecordPendingDecisionResult,
    | AuthorizationDeniedError
    | StaleVersionConflictError
    | StoragePersistenceError
  >

  readonly commitAuthorizedDecision: (
    input: CommitAuthorizedDecisionInput,
  ) => Effect.Effect<
    CommitAuthorizedDecisionResult,
    | AuthorizationDeniedError
    | StaleVersionConflictError
    | CommandNotFoundError
    | StoragePersistenceError
  >

  readonly claimActiveAttempt: (
    input: ClaimActiveAttemptInput,
  ) => Effect.Effect<
    ClaimActiveAttemptResult,
    | ActiveAttemptConflictError
    | AuthorizationDeniedError
    | StoragePersistenceError
  >

  readonly getChangeRequestSnapshot: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
  }) => Effect.Effect<ChangeRequestSnapshot, StoragePersistenceError>

  readonly publishInboxEvent: (
    input: PublishInboxEventInput,
  ) => Effect.Effect<{ readonly inboxVersion: number }, StoragePersistenceError>

  readonly getInboxEvents: (input: {
    readonly organizationId: OrganizationId
    readonly sinceVersion: number
    readonly limit: number
  }) => Effect.Effect<InboxEventsSlice, StoragePersistenceError>

  readonly isSubscriberRevoked: (input: {
    readonly organizationId: OrganizationId
    readonly actorUserId: UserId
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly revokeSubscriber: (input: {
    readonly organizationId: OrganizationId
    readonly actorUserId: UserId
    readonly reason: InboxRevocationReason
    readonly revokedAtMs: number
  }) => Effect.Effect<void, StoragePersistenceError>
}

export class AuthorityStore extends Context.Service<
  AuthorityStore,
  AuthorityStoreShape
>()('@patchplane/core/ports/AuthorityStore') {}
