import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  type ChangeRequestSnapshot,
  computeWebAuthnChallengeDigest,
  type DecisionStatus,
  hasWriteOrHigherRepoPermission,
  isAllowedDelegatedMcpConfigKey,
  isHumanAttestedAction,
  isSurfaceAllowedToInitiate,
  LIVE_PERMISSION_MAX_AGE_MS,
  WEBAUTHN_CHALLENGE_MAX_TTL_MS,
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
  WebAuthnStepUpDurationMs,
} from '@patchplane/observability/Metrics'
import {
  withObservedSpan,
  withTimedObservedSpan,
} from '@patchplane/observability/Observability'
import {
  AuthorityStore,
  type ClaimActiveAttemptResult,
} from '../ports/AuthorityStore.ts'

export interface AuthorityPolicyConfigShape {
  readonly expectedInboxRpId: string
  readonly livePermissionMaxAgeMs: number
}

export class AuthorityPolicyConfig extends Context.Service<
  AuthorityPolicyConfig,
  AuthorityPolicyConfigShape
>()('@patchplane/core/services/AuthorityService/AuthorityPolicyConfig') {}

const LivePermissionFreshnessSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 30_000 })),
  ),
)

/**
 * Loads `AuthorityPolicyConfig` via `effect/Config`, enforcing the normative
 * S-16 `<= 30_000ms` live GitHub permission freshness bound at startup.
 */
export const AuthorityPolicyConfigFromConfig: Layer.Layer<
  AuthorityPolicyConfig,
  Config.ConfigError
> = Layer.effect(
  AuthorityPolicyConfig,
  Config.all({
    expectedInboxRpId: Config.NonEmptyString('PATCHPLANE_INBOX_RP_ID'),
    livePermissionMaxAgeMs: Config.schema(
      LivePermissionFreshnessSchema,
      'PATCHPLANE_LIVE_PERMISSION_MAX_AGE_MS',
    ).pipe(Config.withDefault(30_000)),
  }),
)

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
    readonly confirmingUserId: UserId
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
    ClaimActiveAttemptResult,
    | AuthorizationDeniedError
    | ActiveAttemptConflictError
    | CommandNotFoundError
    | StoragePersistenceError
  >

  readonly getSnapshot: (input: {
    readonly entityKey: string
    readonly organizationId: OrganizationId
    readonly actorUserId: UserId
    readonly surface: InterfaceSurface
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
      const livePerm = yield* store.checkLiveRepoPermission({
        organizationId: input.organizationId,
        repositoryNodeId: parts.repositoryNodeId,
        userId: input.userId,
      })
      const nowMs = yield* Clock.currentTimeMillis
      const permDenial = Match.value({
        stale: nowMs - livePerm.verifiedAtMs > policy.livePermissionMaxAgeMs,
        missingWrite:
          input.requireWrite &&
          !hasWriteOrHigherRepoPermission(livePerm.permission),
        missingRead: !input.requireWrite && livePerm.permission === 'none',
      }).pipe(
        Match.when({ stale: true }, () => 'stale_github_permission' as const),
        Match.when(
          { missingWrite: true },
          () => 'missing_repo_authority' as const,
        ),
        Match.when(
          { missingRead: true },
          () => 'missing_repo_authority' as const,
        ),
        Match.orElse(() => undefined),
      )
      if (permDenial !== undefined) {
        return yield* deny({
          reason: permDenial,
          surface: input.surface,
        })
      }
      return { parts, livePerm, nowMs } as const
    })

    const executeCommand: AuthorityServiceShape['executeCommand'] = Effect.fn(
      'AuthorityService.executeCommand',
    )(function* (input) {
      const command = yield* store
        .getCommand({
          organizationId: input.organizationId,
          commandId: input.commandId,
        })
        .pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  CommandNotFoundError.make({ commandId: input.commandId }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        )
      const executeDenial = Match.value({
        tenantMismatch:
          command.organizationId !== input.organizationId ||
          command.actor.organizationId !== input.organizationId ||
          String(command.changeRequestKey) !== input.entityKey,
        surfaceDisallowed: !isSurfaceAllowedToInitiate({
          actionKind: command.actionKind,
          surface: command.actor.surface,
        }),
      }).pipe(
        Match.when({ tenantMismatch: true }, () => 'tenant_mismatch' as const),
        Match.when(
          { surfaceDisallowed: true },
          () => 'surface_action_forbidden' as const,
        ),
        Match.orElse(() => undefined),
      )
      if (executeDenial !== undefined) {
        return yield* deny({
          reason: executeDenial,
          surface: command.actor.surface,
        })
      }
      if (command.actionKind === 'start_verification_attempt') {
        return yield* deny({
          reason: 'action_kind_mismatch',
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

      return yield* Match.value(command.actionKind).pipe(
        Match.whenOr(
          'requirement_approval',
          'waiver',
          'extension_activation',
          'policy_budget_egress_change',
          'mcp_grant_issuance',
          'derived_check_challenge',
          'check_promotion',
          () => {
            if (
              command.status !== 'queued' &&
              command.status !== 'pending_webauthn'
            ) {
              return deny({
                reason: 'command_not_pending',
                surface: command.actor.surface,
              })
            }
            // Normative S-02 / ADR 0011 invariant: no bearer-only completion for any
            // human-attested action category across Web Inbox, GitHub, CLI, or MCP.
            return store
              .recordPendingDecision({
                organizationId: input.organizationId,
                command,
              })
              .pipe(
                withObservedSpan(
                  'AuthorityService.recordPendingHumanAttested',
                  {
                    organizationId: input.organizationId,
                    surface: command.actor.surface,
                    actionKind: command.actionKind,
                  },
                ),
                Effect.map((pending) => ({
                  decisionVersion: pending.decisionVersion,
                  status: pending.status,
                })),
              )
          },
        ),
        Match.when('delegated_config_update', () =>
          Effect.gen(function* () {
            const delegatedPrecheck = Match.value({
              notQueued: command.status !== 'queued',
              badKey:
                command.configKey === undefined ||
                !isAllowedDelegatedMcpConfigKey(command.configKey),
            }).pipe(
              Match.when(
                { notQueued: true },
                () => 'command_not_pending' as const,
              ),
              Match.when(
                { badKey: true },
                () => 'disallowed_config_key' as const,
              ),
              Match.orElse(() => undefined),
            )
            if (delegatedPrecheck !== undefined) {
              if (delegatedPrecheck === 'disallowed_config_key') {
                yield* recordMcpGrantDenied('disallowed_config_key')
              }
              return yield* deny({
                reason: delegatedPrecheck,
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
              const grant = yield* store
                .getMcpGrant({
                  organizationId: input.organizationId,
                  grantId,
                })
                .pipe(
                  Effect.flatMap(
                    Option.match({
                      onNone: () =>
                        recordMcpGrantDenied('grant_invalid_or_revoked').pipe(
                          Effect.andThen(
                            deny({
                              reason: 'grant_invalid_or_revoked',
                              surface: command.actor.surface,
                            }),
                          ),
                        ),
                      onSome: Effect.succeed,
                    }),
                  ),
                )
              const grantDenial = Match.value({
                expiredOrRevoked:
                  grant.revokedAtMs !== undefined ||
                  nowMs > grant.expiresAtMs ||
                  nowMs > grant.idleExpiresAtMs ||
                  grant.usedCalls >= grant.maxCalls,
                // Normative S-05 7-tuple binding (fail-closed on oauthClientId, tokenId, grantedByUserId)
                scopeMismatch:
                  grant.organizationId !== input.organizationId ||
                  grant.repositoryNodeId !== parts.repositoryNodeId ||
                  grant.changeRequestKey !== command.changeRequestKey ||
                  grant.grantedByUserId !== command.actor.userId ||
                  command.actor.oauthClientId === undefined ||
                  grant.oauthClientId !== command.actor.oauthClientId ||
                  command.actor.tokenId === undefined ||
                  grant.tokenId !== command.actor.tokenId,
                disallowedKey: !Arr.some(
                  grant.allowedKeys,
                  (k) => k === command.configKey,
                ),
              }).pipe(
                Match.when(
                  { expiredOrRevoked: true },
                  () => 'grant_invalid_or_revoked' as const,
                ),
                Match.when(
                  { scopeMismatch: true },
                  () => 'grant_scope_mismatch' as const,
                ),
                Match.when(
                  { disallowedKey: true },
                  () => 'disallowed_config_key' as const,
                ),
                Match.orElse(() => undefined),
              )
              if (grantDenial !== undefined) {
                yield* recordMcpGrantDenied(grantDenial)
                return yield* deny({
                  reason: grantDenial,
                  surface: command.actor.surface,
                })
              }

              const receiptId = yield* generateReceiptId
              const committedAtMs = yield* Clock.currentTimeMillis
              const committed = yield* store.commitAuthorizedDecision({
                organizationId: input.organizationId,
                command,
                confirmingActorUserId: command.actor.userId,
                receiptSurface: command.actor.surface,
                receiptId,
                verifiedPermission: livePerm.permission,
                verifiedPermissionAtMs: livePerm.verifiedAtMs,
                livePermissionMaxAgeMs: policy.livePermissionMaxAgeMs,
                committedAtMs,
                consumeMcpGrantId: grant.grantId,
              })
              return {
                decisionVersion: committed.decisionVersion,
                status: committed.status,
                authorizationReceiptId: committed.receipt.receiptId,
              }
            }

            const receiptId = yield* generateReceiptId
            const committedAtMs = yield* Clock.currentTimeMillis
            const committed = yield* store.commitAuthorizedDecision({
              organizationId: input.organizationId,
              command,
              confirmingActorUserId: command.actor.userId,
              receiptSurface: command.actor.surface,
              receiptId,
              verifiedPermission: livePerm.permission,
              verifiedPermissionAtMs: livePerm.verifiedAtMs,
              livePermissionMaxAgeMs: policy.livePermissionMaxAgeMs,
              committedAtMs,
            })
            return {
              decisionVersion: committed.decisionVersion,
              status: committed.status,
              authorizationReceiptId: committed.receipt.receiptId,
            }
          }),
        ),
        Match.exhaustive,
      )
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
          const confirmDenial = Match.value({
            tenantMismatch:
              command.organizationId !== input.organizationId ||
              command.actor.organizationId !== input.organizationId ||
              String(command.changeRequestKey) !== input.entityKey,
            notHumanAttested: !isHumanAttestedAction(command.actionKind),
            notPending: command.status !== 'pending_webauthn',
          }).pipe(
            Match.when(
              { tenantMismatch: true },
              () => 'tenant_mismatch' as const,
            ),
            Match.when(
              { notHumanAttested: true },
              () => 'action_kind_mismatch' as const,
            ),
            Match.when(
              { notPending: true },
              () => 'command_not_pending' as const,
            ),
            Match.orElse(() => undefined),
          )
          if (confirmDenial !== undefined) {
            return yield* deny({
              reason: confirmDenial,
              surface: 'web_inbox',
            })
          }

          // Verify live write+ repo authority of the CONFIRMING human maintainer
          const { livePerm, nowMs } = yield* verifyTenantAndRepoAuthority({
            entityKey: input.entityKey,
            organizationId: input.organizationId,
            userId: input.confirmingUserId,
            surface: 'web_inbox',
            requireWrite: true,
          })

          const challenge = yield* store
            .getWebAuthnChallenge({
              organizationId: input.organizationId,
              challengeId: input.webauthnChallengeId,
            })
            .pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    deny({
                      reason: 'challenge_invalid_or_expired',
                      surface: 'web_inbox',
                    }),
                  onSome: Effect.succeed,
                }),
              ),
            )
          const challengeDenial = Match.value({
            ttlExceeded:
              challenge.expiresAtMs < challenge.createdAtMs ||
              challenge.expiresAtMs - challenge.createdAtMs >
                WEBAUTHN_CHALLENGE_MAX_TTL_MS,
            invalidOrExpired:
              challenge.consumedAtMs !== undefined ||
              nowMs > challenge.expiresAtMs ||
              challenge.organizationId !== input.organizationId ||
              challenge.commandId !== command.commandId ||
              challenge.changeRequestKey !== command.changeRequestKey ||
              challenge.actorUserId !== input.confirmingUserId,
          }).pipe(
            Match.when(
              { ttlExceeded: true },
              () => 'challenge_ttl_exceeded' as const,
            ),
            Match.when(
              { invalidOrExpired: true },
              () => 'challenge_invalid_or_expired' as const,
            ),
            Match.orElse(() => undefined),
          )
          if (challengeDenial !== undefined) {
            return yield* deny({
              reason: challengeDenial,
              surface: 'web_inbox',
            })
          }

          const proof = yield* store
            .getWebAuthnProofForChallenge({
              organizationId: input.organizationId,
              challengeId: challenge.challengeId,
            })
            .pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    deny({
                      reason: 'webauthn_required',
                      surface: 'web_inbox',
                    }),
                  onSome: Effect.succeed,
                }),
              ),
            )
          const canonicalDigest = computeWebAuthnChallengeDigest({
            commandId: command.commandId,
            actionKind: command.actionKind,
            expectedDecisionVersion: command.expectedDecisionVersion,
            proposalVersionDigest: command.proposalVersionDigest,
            actorUserId: input.confirmingUserId,
            changeRequestKey: command.changeRequestKey,
            nonce: challenge.nonce,
            expiresAtMs: challenge.expiresAtMs,
          })
          const proofDenial = Match.value({
            unverifiedUser: !proof.userVerified,
            rpIdMismatch:
              proof.rpId !== policy.expectedInboxRpId ||
              challenge.rpId !== policy.expectedInboxRpId,
            digestMismatch:
              challenge.expectedDigest !== canonicalDigest ||
              proof.presentedDigest !== canonicalDigest,
          }).pipe(
            Match.when(
              { unverifiedUser: true },
              () => 'webauthn_user_verification_required' as const,
            ),
            Match.when(
              { rpIdMismatch: true },
              () => 'webauthn_rp_id_mismatch' as const,
            ),
            Match.when(
              { digestMismatch: true },
              () => 'challenge_digest_mismatch' as const,
            ),
            Match.orElse(() => undefined),
          )
          if (proofDenial !== undefined) {
            return yield* deny({
              reason: proofDenial,
              surface: 'web_inbox',
            })
          }

          const credential = yield* store
            .getWebAuthnCredential({
              organizationId: input.organizationId,
              userId: input.confirmingUserId,
              credentialId: proof.credentialId,
            })
            .pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    deny({
                      reason: 'webauthn_required',
                      surface: 'web_inbox',
                    }),
                  onSome: Effect.succeed,
                }),
              ),
            )
          const credentialDenial = Match.value({
            rpIdMismatch: credential.rpId !== policy.expectedInboxRpId,
            // WebAuthn L3: synced passkeys may report signCount === 0, whereas
            // hardware authenticators with non-zero counters must strictly increase.
            signCountRollback:
              (credential.signCount > 0 || proof.signCount > 0) &&
              proof.signCount <= credential.signCount,
          }).pipe(
            Match.when(
              { rpIdMismatch: true },
              () => 'webauthn_rp_id_mismatch' as const,
            ),
            Match.when(
              { signCountRollback: true },
              () => 'webauthn_sign_count_rollback' as const,
            ),
            Match.orElse(() => undefined),
          )
          if (credentialDenial !== undefined) {
            return yield* deny({
              reason: credentialDenial,
              surface: 'web_inbox',
            })
          }

          const receiptId = yield* generateReceiptId
          const committedAtMs = yield* Clock.currentTimeMillis
          return yield* store
            .commitAuthorizedDecision({
              organizationId: input.organizationId,
              command,
              confirmingActorUserId: input.confirmingUserId,
              receiptSurface: 'web_inbox',
              receiptId,
              verifiedPermission: livePerm.permission,
              verifiedPermissionAtMs: livePerm.verifiedAtMs,
              livePermissionMaxAgeMs: policy.livePermissionMaxAgeMs,
              committedAtMs,
              requirePendingWebAuthn: true,
              webauthnChallengeId: challenge.challengeId,
              webauthnCredentialId: credential.credentialId,
              expectedSignCount: credential.signCount,
              nextSignCount: proof.signCount,
            })
            .pipe(
              withTimedObservedSpan(
                'AuthorityService.confirmHumanAttestedDecision.commit',
                WebAuthnStepUpDurationMs,
                {
                  organizationId: input.organizationId,
                  actionKind: command.actionKind,
                },
              ),
              Effect.map((committed) => ({
                decisionVersion: committed.decisionVersion,
                status: committed.status,
                authorizationReceiptId: committed.receipt.receiptId,
              })),
            )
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
        const attemptDenial = Match.value({
          tenantMismatch:
            command.organizationId !== input.organizationId ||
            command.actor.organizationId !== input.organizationId ||
            String(command.changeRequestKey) !== input.entityKey,
          wrongKind: command.actionKind !== 'start_verification_attempt',
          notQueued: command.status !== 'queued',
        }).pipe(
          Match.when(
            { tenantMismatch: true },
            () => 'tenant_mismatch' as const,
          ),
          Match.when(
            { wrongKind: true },
            () => 'action_kind_mismatch' as const,
          ),
          Match.when({ notQueued: true }, () => 'command_not_pending' as const),
          Match.orElse(() => undefined),
        )
        if (attemptDenial !== undefined) {
          return yield* deny({
            reason: attemptDenial,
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
          commandId: command.commandId,
          commandSurface: command.actor.surface,
          attemptId: input.attemptId,
          headSha: input.headSha,
          tarballSha256: input.tarballSha256,
        })
      })

    const getSnapshot: AuthorityServiceShape['getSnapshot'] = Effect.fn(
      'AuthorityService.getSnapshot',
    )(function* (input) {
      const { parts } = yield* verifyTenantAndRepoAuthority({
        entityKey: input.entityKey,
        organizationId: input.organizationId,
        userId: input.actorUserId,
        surface: input.surface,
        requireWrite: false,
      })
      return yield* store.getChangeRequestSnapshot({
        organizationId: input.organizationId,
        changeRequestKey: makeChangeRequestKey(parts),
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
