import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import type {
  ActiveAttemptSummary,
  AttemptStatus,
  AuthorizationReceipt,
  InboxEvent,
  McpDelegatedGrantRecord,
  PendingDecisionSummary,
  RepositoryPermissionLevel,
  StoredCommandRecord,
  WebAuthnAssertionProof,
  WebAuthnChallengeRecord,
} from '@patchplane/domain/authority'
import {
  ActiveAttemptConflictError,
  AuthorizationDeniedError,
  StaleVersionConflictError,
} from '@patchplane/domain/errors'
import type {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  RepositoryNodeId,
  UserId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'
import {
  AuthorityStore,
  type ClaimActiveAttemptResult,
  type RepoPermissionCheckResult,
  type StoredWebAuthnCredential,
} from '../ports/AuthorityStore.ts'

interface StoredRepoPermissionEntry {
  readonly organizationId: OrganizationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly userId: UserId
  readonly permission: RepositoryPermissionLevel
  readonly verifiedAtMs: number
}

interface InMemoryStoreState {
  readonly commands: ReadonlyMap<string, StoredCommandRecord>
  readonly repoPermissions: ReadonlyMap<string, StoredRepoPermissionEntry>
  readonly challenges: ReadonlyMap<string, WebAuthnChallengeRecord>
  readonly proofs: ReadonlyMap<string, WebAuthnAssertionProof>
  readonly credentials: ReadonlyMap<string, StoredWebAuthnCredential>
  readonly mcpGrants: ReadonlyMap<string, McpDelegatedGrantRecord>
  readonly receipts: ReadonlyArray<AuthorizationReceipt>
  readonly decisionVersions: ReadonlyMap<string, number>
  readonly pendingDecisions: ReadonlyMap<
    string,
    ReadonlyArray<PendingDecisionSummary>
  >
  readonly attempts: ReadonlyMap<string, ActiveAttemptSummary>
  readonly attemptGenerations: ReadonlyMap<string, number>
  readonly inboxVersions: ReadonlyMap<string, number>
  readonly inboxEvents: ReadonlyMap<string, ReadonlyArray<InboxEvent>>
  readonly revokedSubscribers: ReadonlySet<string>
}

const tenantKey = (orgId: OrganizationId, id: string): string =>
  `${orgId}::${id}`

const permKey = (
  orgId: OrganizationId,
  repoId: RepositoryNodeId,
  userId: UserId,
): string => `${orgId}::${repoId}::${userId}`

const credKey = (
  orgId: OrganizationId,
  userId: UserId,
  credId: WebAuthnCredentialId,
): string => `${orgId}::${userId}::${credId}`

const isAttemptActive = (status: AttemptStatus): boolean =>
  status === 'pending' || status === 'running'

/**
 * Real in-memory fake of `AuthorityStore` for deterministic property-based and
 * Given-When-Then behavior scenario tests (enforcing tenant partitioning,
 * optimistic version fencing, single-use WebAuthn challenge consumption,
 * monotonic signCount updates, atomic permission freshness, MCP grant usage +
 * TTL/idle accounting, partial-unique active attempt locks with generation
 * counters, and durable inbox projection/revocation).
 */
export const makeInMemoryAuthorityStore = Effect.gen(function* () {
  const stateRef = yield* Ref.make<InMemoryStoreState>({
    commands: new Map(),
    repoPermissions: new Map(),
    challenges: new Map(),
    proofs: new Map(),
    credentials: new Map(),
    mcpGrants: new Map(),
    receipts: [],
    decisionVersions: new Map(),
    pendingDecisions: new Map(),
    attempts: new Map(),
    attemptGenerations: new Map(),
    inboxVersions: new Map(),
    inboxEvents: new Map(),
    revokedSubscribers: new Set(),
  })

  const service = AuthorityStore.of({
    getCommand: ({ organizationId, commandId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromUndefinedOr(
            state.commands.get(tenantKey(organizationId, commandId)),
          ),
        ),
      ),

    checkLiveRepoPermission: ({ organizationId, repositoryNodeId, userId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state): RepoPermissionCheckResult => {
          const entry = state.repoPermissions.get(
            permKey(organizationId, repositoryNodeId, userId),
          )
          if (entry === undefined) {
            return { permission: 'none' as const, verifiedAtMs: 0 }
          }
          return {
            permission: entry.permission,
            verifiedAtMs: entry.verifiedAtMs,
          }
        }),
      ),

    hasFreshOrgPermission: ({ organizationId, userId, nowMs, maxAgeMs }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => {
          for (const entry of state.repoPermissions.values()) {
            if (
              entry.organizationId === organizationId &&
              entry.userId === userId &&
              entry.permission !== 'none' &&
              nowMs - entry.verifiedAtMs <= maxAgeMs
            ) {
              return true
            }
          }
          return false
        }),
      ),

    getWebAuthnChallenge: ({ organizationId, challengeId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromUndefinedOr(
            state.challenges.get(tenantKey(organizationId, challengeId)),
          ),
        ),
      ),

    getWebAuthnProofForChallenge: ({ organizationId, challengeId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromUndefinedOr(
            state.proofs.get(tenantKey(organizationId, challengeId)),
          ),
        ),
      ),

    getWebAuthnCredential: ({ organizationId, userId, credentialId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromUndefinedOr(
            state.credentials.get(
              credKey(organizationId, userId, credentialId),
            ),
          ),
        ),
      ),

    registerWebAuthnCredential: ({ credential }) =>
      Ref.update(stateRef, (state) => {
        const key = credKey(
          credential.organizationId,
          credential.userId,
          credential.credentialId,
        )
        if (state.credentials.has(key)) {
          return state
        }
        const next = new Map(state.credentials)
        next.set(key, credential)
        return { ...state, credentials: next }
      }),

    recordVerifiedWebAuthnProof: ({ organizationId, proof }) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Effect.Effect<void, AuthorizationDeniedError>,
          InMemoryStoreState,
        ] => {
          const key = tenantKey(organizationId, proof.challengeId)
          const challenge = state.challenges.get(key)
          if (
            challenge === undefined ||
            challenge.consumedAtMs !== undefined ||
            state.proofs.has(key)
          ) {
            return [
              AuthorizationDeniedError.make({
                reason: 'challenge_invalid_or_expired',
                surface: 'web_inbox',
              }),
              state,
            ]
          }
          const nextProofs = new Map(state.proofs)
          nextProofs.set(key, proof)
          return [Effect.void, { ...state, proofs: nextProofs }]
        },
      ).pipe(Effect.flatten),

    getMcpGrant: ({ organizationId, grantId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromUndefinedOr(
            state.mcpGrants.get(tenantKey(organizationId, grantId)),
          ),
        ),
      ),

    recordPendingDecision: ({ organizationId, command }) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Effect.Effect<
            {
              readonly decisionVersion: number
              readonly status: 'pending_webauthn'
            },
            AuthorizationDeniedError | StaleVersionConflictError
          >,
          InMemoryStoreState,
        ] => {
          const crKey = tenantKey(organizationId, command.changeRequestKey)
          const currentVersion = state.decisionVersions.get(crKey) ?? 0
          if (command.expectedDecisionVersion !== currentVersion) {
            return [
              Effect.fail(
                StaleVersionConflictError.make({
                  expectedVersion: command.expectedDecisionVersion,
                  actualVersion: currentVersion,
                }),
              ),
              state,
            ]
          }
          const cmdKey = tenantKey(organizationId, command.commandId)
          const storedCmd = state.commands.get(cmdKey) ?? command
          if (
            storedCmd.status !== 'queued' &&
            storedCmd.status !== 'pending_webauthn'
          ) {
            return [
              Effect.fail(
                AuthorizationDeniedError.make({
                  reason: 'command_not_pending',
                  surface: command.actor.surface,
                }),
              ),
              state,
            ]
          }
          const nextCommands = new Map(state.commands)
          nextCommands.set(cmdKey, {
            ...storedCmd,
            status: 'pending_webauthn',
          })

          const existing = state.pendingDecisions.get(crKey) ?? []
          const alreadyPending = Arr.some(
            existing,
            (d) => d.commandId === command.commandId,
          )
          if (alreadyPending) {
            return [
              Effect.succeed({
                decisionVersion: currentVersion,
                status: 'pending_webauthn' as const,
              }),
              {
                ...state,
                commands: nextCommands,
              },
            ]
          }
          const nextPending = new Map(state.pendingDecisions)
          nextPending.set(crKey, [
            ...existing,
            {
              decisionId: command.decisionId,
              commandId: command.commandId,
              actionKind: command.actionKind,
              status: 'pending_webauthn',
              proposalVersionDigest: command.proposalVersionDigest,
              initiatedBySurface: command.actor.surface,
            },
          ])
          return [
            Effect.succeed({
              decisionVersion: currentVersion,
              status: 'pending_webauthn' as const,
            }),
            {
              ...state,
              commands: nextCommands,
              pendingDecisions: nextPending,
            },
          ]
        },
      ).pipe(Effect.flatten),

    commitAuthorizedDecision: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Effect.Effect<
            {
              readonly decisionVersion: number
              readonly status: 'approved'
              readonly receipt: AuthorizationReceipt
            },
            AuthorizationDeniedError | StaleVersionConflictError
          >,
          InMemoryStoreState,
        ] => {
          const crKey = tenantKey(
            input.organizationId,
            input.command.changeRequestKey,
          )
          const currentVersion = state.decisionVersions.get(crKey) ?? 0
          const cmdKey = tenantKey(
            input.organizationId,
            input.command.commandId,
          )
          const latestCmd = state.commands.get(cmdKey)
          const expectedStatus = Match.value(
            input.requirePendingWebAuthn === true,
          ).pipe(
            Match.when(true, () => 'pending_webauthn' as const),
            Match.when(false, () => 'queued' as const),
            Match.exhaustive,
          )
          const precheckFailure:
            | AuthorizationDeniedError
            | StaleVersionConflictError
            | undefined = Match.value({
            stalePermission:
              input.committedAtMs - input.verifiedPermissionAtMs >
              input.livePermissionMaxAgeMs,
            versionConflict:
              input.command.expectedDecisionVersion !== currentVersion,
            commandNotPending:
              latestCmd === undefined || latestCmd.status !== expectedStatus,
          }).pipe(
            Match.when({ stalePermission: true }, () =>
              AuthorizationDeniedError.make({
                reason: 'stale_github_permission',
                surface: input.receiptSurface,
              }),
            ),
            Match.when({ versionConflict: true }, () =>
              StaleVersionConflictError.make({
                expectedVersion: input.command.expectedDecisionVersion,
                actualVersion: currentVersion,
              }),
            ),
            Match.when({ commandNotPending: true }, () =>
              AuthorizationDeniedError.make({
                reason: 'command_not_pending',
                surface: input.receiptSurface,
              }),
            ),
            Match.orElse(() => undefined),
          )
          if (precheckFailure !== undefined) {
            return [Effect.fail(precheckFailure), state]
          }

          let nextChallenges = state.challenges
          if (input.webauthnChallengeId !== undefined) {
            const cKey = tenantKey(
              input.organizationId,
              input.webauthnChallengeId,
            )
            const challenge = state.challenges.get(cKey)
            if (
              challenge === undefined ||
              challenge.consumedAtMs !== undefined ||
              input.committedAtMs > challenge.expiresAtMs ||
              challenge.commandId !== input.command.commandId ||
              challenge.changeRequestKey !== input.command.changeRequestKey ||
              challenge.actorUserId !== input.confirmingActorUserId
            ) {
              return [
                Effect.fail(
                  AuthorizationDeniedError.make({
                    reason: 'challenge_invalid_or_expired',
                    surface: 'web_inbox',
                  }),
                ),
                state,
              ]
            }
            const updatedChallenges = new Map(state.challenges)
            updatedChallenges.set(cKey, {
              ...challenge,
              consumedAtMs: input.committedAtMs,
            })
            nextChallenges = updatedChallenges
          }

          let nextCredentials = state.credentials
          if (
            input.webauthnCredentialId !== undefined &&
            input.nextSignCount !== undefined
          ) {
            const k = credKey(
              input.organizationId,
              input.confirmingActorUserId,
              input.webauthnCredentialId,
            )
            const existingCred = state.credentials.get(k)
            if (existingCred === undefined) {
              return [
                Effect.fail(
                  AuthorizationDeniedError.make({
                    reason: 'webauthn_required',
                    surface: 'web_inbox',
                  }),
                ),
                state,
              ]
            }
            const signCountInvalid =
              (input.expectedSignCount !== undefined &&
                existingCred.signCount !== input.expectedSignCount) ||
              ((existingCred.signCount > 0 || input.nextSignCount > 0) &&
                input.nextSignCount <= existingCred.signCount)
            if (signCountInvalid) {
              return [
                Effect.fail(
                  AuthorizationDeniedError.make({
                    reason: 'webauthn_sign_count_rollback',
                    surface: 'web_inbox',
                  }),
                ),
                state,
              ]
            }
            const updatedCredentials = new Map(state.credentials)
            updatedCredentials.set(k, {
              ...existingCred,
              signCount: input.nextSignCount,
            })
            nextCredentials = updatedCredentials
          }

          let nextGrants = state.mcpGrants
          if (input.consumeMcpGrantId !== undefined) {
            const gKey = tenantKey(
              input.organizationId,
              input.consumeMcpGrantId,
            )
            const grant = state.mcpGrants.get(gKey)
            if (
              grant === undefined ||
              grant.revokedAtMs !== undefined ||
              input.committedAtMs > grant.expiresAtMs ||
              input.committedAtMs > grant.idleExpiresAtMs ||
              grant.usedCalls >= grant.maxCalls
            ) {
              return [
                Effect.fail(
                  AuthorizationDeniedError.make({
                    reason: 'grant_invalid_or_revoked',
                    surface: 'mcp',
                  }),
                ),
                state,
              ]
            }
            const updatedGrants = new Map(state.mcpGrants)
            updatedGrants.set(gKey, {
              ...grant,
              usedCalls: grant.usedCalls + 1,
              idleExpiresAtMs: Math.min(
                grant.expiresAtMs,
                input.committedAtMs + grant.idleTimeoutMs,
              ),
            })
            nextGrants = updatedGrants
          }

          const nextVersion = currentVersion + 1
          const nextVersions = new Map(state.decisionVersions)
          nextVersions.set(crKey, nextVersion)

          const nextCommands = new Map(state.commands)
          nextCommands.set(cmdKey, {
            ...(latestCmd ?? input.command),
            status: 'approved',
          })

          const nextPending = new Map(state.pendingDecisions)
          const remaining = Arr.filter(
            state.pendingDecisions.get(crKey) ?? [],
            (d) => d.commandId !== input.command.commandId,
          )
          nextPending.set(crKey, remaining)

          const receipt: AuthorizationReceipt = {
            receiptId: input.receiptId,
            organizationId: input.organizationId,
            changeRequestKey: input.command.changeRequestKey,
            commandId: input.command.commandId,
            actionKind: input.command.actionKind,
            actorUserId: input.confirmingActorUserId,
            surface: input.receiptSurface,
            decisionVersion: nextVersion,
            verifiedPermission: input.verifiedPermission,
            verifiedPermissionAtMs: input.verifiedPermissionAtMs,
            webauthnChallengeId: input.webauthnChallengeId,
            committedAtMs: input.committedAtMs,
          }

          return [
            Effect.succeed({
              decisionVersion: nextVersion,
              status: 'approved' as const,
              receipt,
            }),
            {
              ...state,
              commands: nextCommands,
              challenges: nextChallenges,
              credentials: nextCredentials,
              mcpGrants: nextGrants,
              decisionVersions: nextVersions,
              pendingDecisions: nextPending,
              receipts: [...state.receipts, receipt],
            },
          ]
        },
      ).pipe(Effect.flatten),

    claimActiveAttempt: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Effect.Effect<
            ClaimActiveAttemptResult,
            ActiveAttemptConflictError | AuthorizationDeniedError
          >,
          InMemoryStoreState,
        ] => {
          const cmdKey = tenantKey(input.organizationId, input.commandId)
          const storedCmd = state.commands.get(cmdKey)
          if (storedCmd === undefined || storedCmd.status !== 'queued') {
            return [
              Effect.fail(
                AuthorizationDeniedError.make({
                  reason: 'command_not_pending',
                  surface: input.commandSurface,
                }),
              ),
              state,
            ]
          }

          const crKey = tenantKey(input.organizationId, input.changeRequestKey)
          const current = state.attempts.get(crKey)
          if (current !== undefined && isAttemptActive(current.status)) {
            return [
              Effect.fail(
                ActiveAttemptConflictError.make({
                  changeRequestKey: input.changeRequestKey,
                  activeAttemptId: current.attemptId,
                  activeGeneration: current.generation,
                }),
              ),
              state,
            ]
          }
          const nextGen = (state.attemptGenerations.get(crKey) ?? 0) + 1
          const claimed: ActiveAttemptSummary = {
            attemptId: input.attemptId,
            generation: nextGen,
            headSha: input.headSha,
            tarballSha256: input.tarballSha256,
            status: 'pending',
          }
          const nextAttempts = new Map(state.attempts)
          nextAttempts.set(crKey, claimed)
          const nextGens = new Map(state.attemptGenerations)
          nextGens.set(crKey, nextGen)
          const nextCommands = new Map(state.commands)
          nextCommands.set(cmdKey, {
            ...storedCmd,
            status: 'approved',
          })
          const decisionVersion = state.decisionVersions.get(crKey) ?? 0
          return [
            Effect.succeed({ attempt: claimed, decisionVersion }),
            {
              ...state,
              commands: nextCommands,
              attempts: nextAttempts,
              attemptGenerations: nextGens,
            },
          ]
        },
      ).pipe(Effect.flatten),

    getChangeRequestSnapshot: ({ organizationId, changeRequestKey }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const crKey = tenantKey(organizationId, changeRequestKey)
          const latestAttempt = state.attempts.get(crKey)
          const base = {
            changeRequestKey,
            organizationId,
            decisionVersion: state.decisionVersions.get(crKey) ?? 0,
            pendingDecisions: state.pendingDecisions.get(crKey) ?? [],
          }
          if (
            latestAttempt === undefined ||
            !isAttemptActive(latestAttempt.status)
          ) {
            return base
          }
          return { ...base, activeAttempt: latestAttempt }
        }),
      ),

    publishInboxEvent: (input) =>
      Ref.modify(stateRef, (state) => {
        const orgKey = String(input.organizationId)
        const nextVersion = (state.inboxVersions.get(orgKey) ?? 0) + 1
        const baseEvent = {
          inboxVersion: nextVersion,
          organizationId: input.organizationId,
          repositoryNodeId: input.repositoryNodeId,
          changeRequestKey: input.changeRequestKey,
          decisionVersion: input.decisionVersion,
          eventType: input.eventType,
          emittedAtMs: input.emittedAtMs,
        }
        const event: InboxEvent = Match.value(input.attemptGeneration).pipe(
          Match.when(Match.undefined, () => baseEvent),
          Match.orElse((attemptGeneration) => ({
            ...baseEvent,
            attemptGeneration,
          })),
        )
        const existing = state.inboxEvents.get(orgKey) ?? []
        const nextVersions = new Map(state.inboxVersions)
        nextVersions.set(orgKey, nextVersion)
        const nextEvents = new Map(state.inboxEvents)
        nextEvents.set(orgKey, [...existing, event])
        return [
          { inboxVersion: nextVersion },
          {
            ...state,
            inboxVersions: nextVersions,
            inboxEvents: nextEvents,
          },
        ] as const
      }),

    getInboxEvents: ({ organizationId, sinceVersion, limit }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const orgKey = String(organizationId)
          const inboxVersion = state.inboxVersions.get(orgKey) ?? 0
          const filtered = Arr.filter(
            state.inboxEvents.get(orgKey) ?? [],
            (evt) => evt.inboxVersion > sinceVersion,
          )
          return {
            inboxVersion,
            events: Arr.take(filtered, limit),
          }
        }),
      ),

    isSubscriberRevoked: ({ organizationId, actorUserId }) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          state.revokedSubscribers.has(tenantKey(organizationId, actorUserId)),
        ),
      ),

    revokeSubscriber: ({ organizationId, actorUserId }) =>
      Ref.update(stateRef, (state) => {
        const next = new Set(state.revokedSubscribers)
        next.add(tenantKey(organizationId, actorUserId))
        return { ...state, revokedSubscribers: next }
      }),
  })

  return {
    layer: Layer.succeed(AuthorityStore, service),
    putCommand: (command: StoredCommandRecord) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.commands)
        next.set(tenantKey(command.organizationId, command.commandId), command)
        return { ...state, commands: next }
      }),
    setRepoPermission: (input: {
      readonly organizationId: OrganizationId
      readonly repositoryNodeId: RepositoryNodeId
      readonly userId: UserId
      readonly permission: RepositoryPermissionLevel
      readonly verifiedAtMs: number
    }) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.repoPermissions)
        next.set(
          permKey(input.organizationId, input.repositoryNodeId, input.userId),
          {
            organizationId: input.organizationId,
            repositoryNodeId: input.repositoryNodeId,
            userId: input.userId,
            permission: input.permission,
            verifiedAtMs: input.verifiedAtMs,
          },
        )
        return { ...state, repoPermissions: next }
      }),
    putWebAuthnCredential: (credential: StoredWebAuthnCredential) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.credentials)
        next.set(
          credKey(
            credential.organizationId,
            credential.userId,
            credential.credentialId,
          ),
          credential,
        )
        return { ...state, credentials: next }
      }),
    putWebAuthnChallenge: (input: {
      readonly challenge: WebAuthnChallengeRecord
      readonly proof?: WebAuthnAssertionProof
    }) =>
      Ref.update(stateRef, (state) => {
        const nextChallenges = new Map(state.challenges)
        nextChallenges.set(
          tenantKey(
            input.challenge.organizationId,
            input.challenge.challengeId,
          ),
          input.challenge,
        )
        const nextProofs = new Map(state.proofs)
        if (input.proof !== undefined) {
          nextProofs.set(
            tenantKey(
              input.challenge.organizationId,
              input.challenge.challengeId,
            ),
            input.proof,
          )
        }
        return { ...state, challenges: nextChallenges, proofs: nextProofs }
      }),
    putMcpGrant: (grant: McpDelegatedGrantRecord) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.mcpGrants)
        next.set(tenantKey(grant.organizationId, grant.grantId), grant)
        return { ...state, mcpGrants: next }
      }),
    completeAttempt: (input: {
      readonly organizationId: OrganizationId
      readonly changeRequestKey: ChangeRequestKey
      readonly attemptId: AttemptId
      readonly status: 'passed' | 'failed' | 'tampered' | 'cancelled'
    }) =>
      Ref.update(stateRef, (state) => {
        const crKey = tenantKey(input.organizationId, input.changeRequestKey)
        const existing = state.attempts.get(crKey)
        if (existing === undefined || existing.attemptId !== input.attemptId) {
          return state
        }
        const nextAttempts = new Map(state.attempts)
        nextAttempts.set(crKey, { ...existing, status: input.status })
        return { ...state, attempts: nextAttempts }
      }),
    listReceipts: Ref.get(stateRef).pipe(Effect.map((s) => s.receipts)),
  } as const
})
