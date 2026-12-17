import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import {
  type ActiveAttemptSummary,
  type ChangeRequestSnapshot,
  type DecisionStatus,
  hasWriteOrHigherRepoPermission,
  isAllowedDelegatedMcpConfigKey,
  isHumanAttestedAction,
  LIVE_PERMISSION_MAX_AGE_MS,
} from '@patchplane/domain/authority'
import {
  type ActiveAttemptConflictError,
  AuthorizationDeniedError,
  type AuthorizationDeniedReason,
  CommandNotFoundError,
  type StaleVersionConflictError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  type AttemptId,
  AuthorizationReceiptId,
  type CommandId,
  type CommitSha,
  type InterfaceSurface,
  makeChangeRequestKey,
  type OrganizationId,
  parseChangeRequestKey,
  type Sha256Hex,
  type UserId,
  type WebAuthnChallengeId,
} from '@patchplane/domain/ids'
import {
  recordAuthDenied,
  recordMcpGrantDenied,
} from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { AuthorityStore } from '../ports/AuthorityStore.ts'

export interface AuthorityPolicyConfigShape {
  readonly expectedInboxRpId: string
  readonly livePermissionMaxAgeMs: number
}

export class AuthorityPolicyConfig extends Context.Service<
  AuthorityPolicyConfig,
  AuthorityPolicyConfigShape
>()('@patchplane/core/services/AuthorityService/AuthorityPolicyConfig') {}

export const DefaultAuthorityPolicyConfigLayer = Layer.succeed(
  AuthorityPolicyConfig,
  AuthorityPolicyConfig.of({
    expectedInboxRpId: 'inbox.patchplane.dev',
    livePermissionMaxAgeMs: LIVE_PERMISSION_MAX_AGE_MS,
  }),
)

export interface ExecuteCommandResult {
  readonly decisionVersion: number
  readonly status: DecisionStatus
  readonly authorizationReceiptId?: AuthorizationReceiptId
}

export interface ConfirmDecisionResult {
  readonly decisionVersion: number
  readonly status: DecisionStatus
  readonly authorizationReceiptId: AuthorizationReceiptId
}

export interface AuthorityServiceShape {
  readonly executeCommand: (input: {
    readonly entityKey: string
    readonly organizationId: OrganizationId
    readonly commandId: CommandId
  }) => Effect.Effect<
    ExecuteCommandResult,
    | AuthorizationDeniedError
    | StaleVersionConflictError
    | CommandNotFoundError
    | StoragePersistenceError
  >

  readonly confirmHumanAttestedDecision: (input: {
    readonly entityKey: string
    readonly organizationId: OrganizationId
    readonly commandId: CommandId
    readonly webauthnChallengeId: WebAuthnChallengeId
  }) => Effect.Effect<
    ConfirmDecisionResult,
    | AuthorizationDeniedError
    | StaleVersionConflictError
    | CommandNotFoundError
    | StoragePersistenceError
  >

  readonly startVerificationAttempt: (input: {
    readonly entityKey: string
    readonly organizationId: OrganizationId
    readonly commandId: CommandId
    readonly attemptId: AttemptId
    readonly headSha: CommitSha
    readonly tarballSha256: Sha256Hex
  }) => Effect.Effect<
    ActiveAttemptSummary,
    | AuthorizationDeniedError
    | ActiveAttemptConflictError
    | CommandNotFoundError
    | StoragePersistenceError
  >

  readonly getSnapshot: (input: {
    readonly entityKey: string
    readonly organizationId: OrganizationId
    readonly actorUserId: UserId
  }) => Effect.Effect<
    ChangeRequestSnapshot,
    AuthorizationDeniedError | StoragePersistenceError
  >
}

export class AuthorityService extends Context.Service<
  AuthorityService,
  AuthorityServiceShape
>()('@patchplane/core/services/AuthorityService') {}

const deny = (input: {
  readonly reason: AuthorizationDeniedReason
  readonly surface: InterfaceSurface
}): Effect.Effect<never, AuthorizationDeniedError> =>
  recordAuthDenied({ surface: input.surface, reason: input.reason }).pipe(
    Effect.andThen(
      Effect.fail(
        AuthorizationDeniedError.make({
          reason: input.reason,
          surface: input.surface,
        }),
      ),
    ),
  )

const requireEntityKeyParts = (input: {
  readonly entityKey: string
  readonly organizationId: OrganizationId
  readonly surface: InterfaceSurface
}) =>
  Effect.gen(function* () {
    const parsed = parseChangeRequestKey(input.entityKey)
    if (Option.isNone(parsed)) {
      return yield* deny({
        reason: 'invalid_entity_key',
        surface: input.surface,
      })
    }
    if (parsed.value.organizationId !== input.organizationId) {
      return yield* deny({
        reason: 'tenant_mismatch',
        surface: input.surface,
      })
    }
    return parsed.value
  })

/** @stability unstable */
export const AuthorityServiceLive = Layer.effect(
  AuthorityService,
  Effect.gen(function* () {
    const store = yield* AuthorityStore
    const policy = yield* AuthorityPolicyConfig
    const secureRandom = yield* SecureRandom.SecureRandom

    const generateReceiptId = secureRandom.uuidV7().pipe(
      Effect.map((id) => AuthorizationReceiptId.make(`rcpt_${id}`)),
      Effect.orDie,
    )

    const verifyTenantAndRepoAuthority = Effect.fn(
      'AuthorityService.verifyTenantAndRepoAuthority',
    )(function* (input: {
      readonly entityKey: string
      readonly organizationId: OrganizationId
      readonly userId: UserId
      readonly surface: InterfaceSurface
      readonly requireWrite: boolean
    }) {
      const parts = yield* requireEntityKeyParts({
        entityKey: input.entityKey,
        organizationId: input.organizationId,
        surface: input.surface,
      })
      const nowMs = yield* Clock.currentTimeMillis
      const livePerm = yield* store.checkLiveRepoPermission({
        organizationId: input.organizationId,
        repositoryNodeId: parts.repositoryNodeId,
        userId: input.userId,
      })
      if (nowMs - livePerm.verifiedAtMs > policy.livePermissionMaxAgeMs) {
        return yield* deny({
          reason: 'stale_github_permission',
          surface: input.surface,
        })
      }
      if (
        input.requireWrite &&
        !hasWriteOrHigherRepoPermission(livePerm.permission)
      ) {
        return yield* deny({
          reason: 'missing_repo_authority',
          surface: input.surface,
        })
      }
      if (!input.requireWrite && livePerm.permission === 'none') {
        return yield* deny({
          reason: 'missing_repo_authority',
          surface: input.surface,
        })
      }
      return { parts, livePerm, nowMs } as const
    })

    const executeCommand: AuthorityServiceShape['executeCommand'] = Effect.fn(
      'AuthorityService.executeCommand',
    )(function* (input) {
      const maybeCommand = yield* store.getCommand({
        organizationId: input.organizationId,
        commandId: input.commandId,
      })
      if (Option.isNone(maybeCommand)) {
        return yield* CommandNotFoundError.make({ commandId: input.commandId })
      }
      const command = maybeCommand.value
      if (
        command.organizationId !== input.organizationId ||
        command.actor.organizationId !== input.organizationId ||
        String(command.changeRequestKey) !== input.entityKey
      ) {
        return yield* deny({
          reason: 'tenant_mismatch',
          surface: command.actor.surface,
        })
      }

      const { parts, livePerm, nowMs } = yield* verifyTenantAndRepoAuthority({
        entityKey: input.entityKey,
        organizationId: input.organizationId,
        userId: command.actor.userId,
        surface: command.actor.surface,
        requireWrite: true,
      })

      // Normative S-02 / ADR 0011 invariant: no bearer-only completion for any
      // human-attested action category across Web Inbox, GitHub, CLI, or MCP.
      if (isHumanAttestedAction(command.actionKind)) {
        const pending = yield* store
          .recordPendingDecision({
            organizationId: input.organizationId,
            command,
          })
          .pipe(
            withObservedSpan('AuthorityService.recordPendingHumanAttested', {
              organizationId: input.organizationId,
              surface: command.actor.surface,
              actionKind: command.actionKind,
            }),
          )
        return {
          decisionVersion: pending.decisionVersion,
          status: pending.status,
        }
      }

      if (command.actionKind === 'delegated_config_update') {
        if (
          command.configKey === undefined ||
          !isAllowedDelegatedMcpConfigKey(command.configKey)
        ) {
          yield* recordMcpGrantDenied('disallowed_config_key')
          return yield* deny({
            reason: 'disallowed_config_key',
            surface: command.actor.surface,
          })
        }

        if (command.actor.surface === 'mcp') {
          const grantId = command.actor.mcpGrantId
          if (grantId === undefined) {
            yield* recordMcpGrantDenied('grant_invalid_or_revoked')
            return yield* deny({
              reason: 'grant_invalid_or_revoked',
              surface: command.actor.surface,
            })
          }
          const maybeGrant = yield* store.getMcpGrant({
            organizationId: input.organizationId,
            grantId,
          })
          if (Option.isNone(maybeGrant)) {
            yield* recordMcpGrantDenied('grant_invalid_or_revoked')
            return yield* deny({
              reason: 'grant_invalid_or_revoked',
              surface: command.actor.surface,
            })
          }
          const grant = maybeGrant.value
          if (
            grant.revokedAtMs !== undefined ||
            nowMs > grant.expiresAtMs ||
            nowMs > grant.idleExpiresAtMs ||
            grant.usedCalls >= grant.maxCalls
          ) {
            yield* recordMcpGrantDenied('grant_invalid_or_revoked')
            return yield* deny({
              reason: 'grant_invalid_or_revoked',
              surface: command.actor.surface,
            })
          }
          if (
            grant.organizationId !== input.organizationId ||
            grant.repositoryNodeId !== parts.repositoryNodeId ||
            grant.changeRequestKey !== command.changeRequestKey ||
            (command.actor.oauthClientId !== undefined &&
              grant.oauthClientId !== command.actor.oauthClientId)
          ) {
            yield* recordMcpGrantDenied('grant_scope_mismatch')
            return yield* deny({
              reason: 'grant_scope_mismatch',
              surface: command.actor.surface,
            })
          }
          const allowedByGrant = Arr.some(
            grant.allowedKeys,
            (k) => k === command.configKey,
          )
          if (!allowedByGrant) {
            yield* recordMcpGrantDenied('disallowed_config_key')
            return yield* deny({
              reason: 'disallowed_config_key',
              surface: command.actor.surface,
            })
          }

          const receiptId = yield* generateReceiptId
          const committed = yield* store.commitAuthorizedDecision({
            organizationId: input.organizationId,
            command,
            receiptId,
            verifiedPermission: livePerm.permission,
            verifiedPermissionAtMs: livePerm.verifiedAtMs,
            committedAtMs: nowMs,
            consumeMcpGrantId: grant.grantId,
          })
          return {
            decisionVersion: committed.decisionVersion,
            status: committed.status,
            authorizationReceiptId: committed.receipt.receiptId,
          }
        }
      }

      const receiptId = yield* generateReceiptId
      const committed = yield* store.commitAuthorizedDecision({
        organizationId: input.organizationId,
        command,
        receiptId,
        verifiedPermission: livePerm.permission,
        verifiedPermissionAtMs: livePerm.verifiedAtMs,
        committedAtMs: nowMs,
      })
      return {
        decisionVersion: committed.decisionVersion,
        status: committed.status,
        authorizationReceiptId: committed.receipt.receiptId,
      }
    })

    const confirmHumanAttestedDecision: AuthorityServiceShape['confirmHumanAttestedDecision'] =
      Effect.fn('AuthorityService.confirmHumanAttestedDecision')(
        function* (input) {
          const maybeCommand = yield* store.getCommand({
            organizationId: input.organizationId,
            commandId: input.commandId,
          })
          if (Option.isNone(maybeCommand)) {
            return yield* CommandNotFoundError.make({
              commandId: input.commandId,
            })
          }
          const command = maybeCommand.value
          if (
            command.organizationId !== input.organizationId ||
            String(command.changeRequestKey) !== input.entityKey
          ) {
            return yield* deny({
              reason: 'tenant_mismatch',
              surface: 'web_inbox',
            })
          }

          const { livePerm, nowMs } = yield* verifyTenantAndRepoAuthority({
            entityKey: input.entityKey,
            organizationId: input.organizationId,
            userId: command.actor.userId,
            surface: 'web_inbox',
            requireWrite: true,
          })

          const maybeChallenge = yield* store.getWebAuthnChallenge({
            organizationId: input.organizationId,
            challengeId: input.webauthnChallengeId,
          })
          if (Option.isNone(maybeChallenge)) {
            return yield* deny({
              reason: 'challenge_invalid_or_expired',
              surface: 'web_inbox',
            })
          }
          const challenge = maybeChallenge.value
          if (
            challenge.consumedAtMs !== undefined ||
            nowMs > challenge.expiresAtMs ||
            challenge.commandId !== command.commandId ||
            challenge.changeRequestKey !== command.changeRequestKey ||
            challenge.actorUserId !== command.actor.userId
          ) {
            return yield* deny({
              reason: 'challenge_invalid_or_expired',
              surface: 'web_inbox',
            })
          }

          const maybeProof = yield* store.getWebAuthnProofForChallenge({
            organizationId: input.organizationId,
            challengeId: challenge.challengeId,
          })
          if (Option.isNone(maybeProof)) {
            return yield* deny({
              reason: 'webauthn_required',
              surface: 'web_inbox',
            })
          }
          const proof = maybeProof.value
          if (!proof.userVerified) {
            return yield* deny({
              reason: 'webauthn_user_verification_required',
              surface: 'web_inbox',
            })
          }
          if (
            proof.rpId !== policy.expectedInboxRpId ||
            challenge.rpId !== policy.expectedInboxRpId
          ) {
            return yield* deny({
              reason: 'webauthn_rp_id_mismatch',
              surface: 'web_inbox',
            })
          }
          if (proof.presentedDigest !== challenge.expectedDigest) {
            return yield* deny({
              reason: 'challenge_digest_mismatch',
              surface: 'web_inbox',
            })
          }

          const maybeCredential = yield* store.getWebAuthnCredential({
            organizationId: input.organizationId,
            userId: command.actor.userId,
            credentialId: proof.credentialId,
          })
          if (Option.isNone(maybeCredential)) {
            return yield* deny({
              reason: 'webauthn_required',
              surface: 'web_inbox',
            })
          }
          const credential = maybeCredential.value
          if (credential.rpId !== policy.expectedInboxRpId) {
            return yield* deny({
              reason: 'webauthn_rp_id_mismatch',
              surface: 'web_inbox',
            })
          }
          // WebAuthn L3: synced passkeys may report signCount === 0, whereas
          // hardware authenticators with non-zero counters must strictly increase.
          if (
            (credential.signCount > 0 || proof.signCount > 0) &&
            proof.signCount <= credential.signCount
          ) {
            return yield* deny({
              reason: 'webauthn_sign_count_rollback',
              surface: 'web_inbox',
            })
          }

          const receiptId = yield* generateReceiptId
          const committed = yield* store.commitAuthorizedDecision({
            organizationId: input.organizationId,
            command,
            receiptId,
            verifiedPermission: livePerm.permission,
            verifiedPermissionAtMs: livePerm.verifiedAtMs,
            committedAtMs: nowMs,
            webauthnChallengeId: challenge.challengeId,
            webauthnCredentialId: credential.credentialId,
            nextSignCount: proof.signCount,
          })
          return {
            decisionVersion: committed.decisionVersion,
            status: committed.status,
            authorizationReceiptId: committed.receipt.receiptId,
          }
        },
      )

    const startVerificationAttempt: AuthorityServiceShape['startVerificationAttempt'] =
      Effect.fn('AuthorityService.startVerificationAttempt')(function* (input) {
        const maybeCommand = yield* store.getCommand({
          organizationId: input.organizationId,
          commandId: input.commandId,
        })
        if (Option.isNone(maybeCommand)) {
          return yield* CommandNotFoundError.make({
            commandId: input.commandId,
          })
        }
        const command = maybeCommand.value
        if (
          command.organizationId !== input.organizationId ||
          String(command.changeRequestKey) !== input.entityKey
        ) {
          return yield* deny({
            reason: 'tenant_mismatch',
            surface: command.actor.surface,
          })
        }

        yield* verifyTenantAndRepoAuthority({
          entityKey: input.entityKey,
          organizationId: input.organizationId,
          userId: command.actor.userId,
          surface: command.actor.surface,
          requireWrite: true,
        })

        return yield* store.claimActiveAttempt({
          organizationId: input.organizationId,
          changeRequestKey: command.changeRequestKey,
          attemptId: input.attemptId,
          headSha: input.headSha,
          tarballSha256: input.tarballSha256,
        })
      })

    const getSnapshot: AuthorityServiceShape['getSnapshot'] = Effect.fn(
      'AuthorityService.getSnapshot',
    )(function* (input) {
      yield* verifyTenantAndRepoAuthority({
        entityKey: input.entityKey,
        organizationId: input.organizationId,
        userId: input.actorUserId,
        surface: 'web_inbox',
        requireWrite: false,
      })
      const parsed = parseChangeRequestKey(input.entityKey)
      if (Option.isNone(parsed)) {
        return yield* deny({
          reason: 'invalid_entity_key',
          surface: 'web_inbox',
        })
      }
      return yield* store.getChangeRequestSnapshot({
        organizationId: input.organizationId,
        changeRequestKey: makeChangeRequestKey(parsed.value),
      })
    })

    return AuthorityService.of({
      executeCommand,
      confirmHumanAttestedDecision,
      startVerificationAttempt,
      getSnapshot,
    })
  }),
)
