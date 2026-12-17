import { ClusterSchema, Entity } from 'effect/cluster'
import { Rpc } from 'effect/rpc'
import * as Schema from 'effect/Schema'
import {
  AttemptStatus,
  ChangeRequestSnapshot,
  DecisionStatus,
  InboxEvent,
  InboxEventType,
  InboxRevocationReason,
} from '@patchplane/domain/authority'
import {
  ActiveAttemptConflictError,
  AuthorizationDeniedError,
  CommandNotFoundError,
  StaleVersionConflictError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  AttemptId,
  AuthorizationReceiptId,
  ChangeRequestKey,
  CommandId,
  CommitSha,
  InterfaceSurface,
  OrganizationId,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
} from '@patchplane/domain/ids'

const EntityCommandError = Schema.Union([
  AuthorizationDeniedError,
  StaleVersionConflictError,
  CommandNotFoundError,
  StoragePersistenceError,
])

const StartAttemptError = Schema.Union([
  AuthorizationDeniedError,
  ActiveAttemptConflictError,
  CommandNotFoundError,
  StoragePersistenceError,
])

const ReadSnapshotError = Schema.Union([
  AuthorizationDeniedError,
  StoragePersistenceError,
])

/**
 * Reference-only `ChangeRequestEntity` cluster RPC protocol (ADR 0011 / S-06 / S-14).
 *
 * Addressed exclusively by immutable composite `ChangeRequestKey`:
 * `${workosOrgId}:${installationId}:${repoNodeId}:${prNumber}`.
 *
 * Envelopes carry ONLY opaque reference IDs and digests — never raw proposal text,
 * untrusted PR/comment bodies, PII, or bearer/cookie credentials.
 *
 * @stability unstable
 */
export const ChangeRequestEntity = Entity.make('ChangeRequest', [
  Rpc.make('ExecuteCommand', {
    payload: {
      commandId: CommandId,
      organizationId: OrganizationId,
    },
    success: Schema.Struct({
      decisionVersion: Schema.Int,
      status: DecisionStatus,
      authorizationReceiptId: Schema.optional(AuthorizationReceiptId),
    }),
    error: EntityCommandError,
  }).annotate(ClusterSchema.Persisted, true),

  Rpc.make('ConfirmHumanAttestedDecision', {
    payload: {
      commandId: CommandId,
      organizationId: OrganizationId,
      confirmingUserId: UserId,
      webauthnChallengeId: WebAuthnChallengeId,
    },
    success: Schema.Struct({
      decisionVersion: Schema.Int,
      status: DecisionStatus,
      authorizationReceiptId: AuthorizationReceiptId,
    }),
    error: EntityCommandError,
  }).annotate(ClusterSchema.Persisted, true),

  Rpc.make('StartVerificationAttempt', {
    payload: {
      commandId: CommandId,
      organizationId: OrganizationId,
      attemptId: AttemptId,
      headSha: CommitSha,
      tarballSha256: Sha256Hex,
    },
    success: Schema.Struct({
      attemptId: AttemptId,
      generation: Schema.Int,
      status: AttemptStatus,
    }),
    error: StartAttemptError,
  }).annotate(ClusterSchema.Persisted, true),

  Rpc.make('GetSnapshot', {
    payload: {
      organizationId: OrganizationId,
      actorUserId: UserId,
      surface: InterfaceSurface,
    },
    success: ChangeRequestSnapshot,
    error: ReadSnapshotError,
  }),
])

/**
 * Stateless per-organization live fan-out entity (ADR 0011 §1).
 * Addressed by `OrganizationId`; projects versioned updates filtered per
 * subscriber by live repository permission and supports explicit eviction.
 *
 * @stability unstable
 */
export const OrganizationInboxEntity = Entity.make('OrganizationInbox', [
  Rpc.make('PublishDecisionUpdate', {
    payload: {
      organizationId: OrganizationId,
      repositoryNodeId: RepositoryNodeId,
      changeRequestKey: ChangeRequestKey,
      decisionVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      attemptGeneration: Schema.optional(
        Schema.Int.check(Schema.isGreaterThan(0)),
      ),
      eventType: InboxEventType,
    },
    success: Schema.Struct({
      inboxVersion: Schema.Int,
    }),
    error: Schema.Union([AuthorizationDeniedError, StoragePersistenceError]),
  }),

  Rpc.make('GetFilteredEvents', {
    payload: {
      organizationId: OrganizationId,
      actorUserId: UserId,
      sinceVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    },
    success: Schema.Struct({
      inboxVersion: Schema.Int,
      events: Schema.Array(InboxEvent),
      evicted: Schema.Boolean,
    }),
    error: Schema.Union([AuthorizationDeniedError, StoragePersistenceError]),
  }),

  Rpc.make('RevokeSubscriberAccess', {
    payload: {
      organizationId: OrganizationId,
      actorUserId: UserId,
      reason: InboxRevocationReason,
    },
    success: Schema.Void,
    error: Schema.Union([AuthorizationDeniedError, StoragePersistenceError]),
  }),
])
