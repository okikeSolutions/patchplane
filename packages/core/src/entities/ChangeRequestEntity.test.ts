import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import { TestRunner } from 'effect/cluster'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  ChangeRequestEntity,
  OrganizationInboxEntity,
} from '@patchplane/contracts/cluster'
import {
  computeWebAuthnChallengeDigest,
  isSurfaceAllowedToInitiate,
  MCP_GRANT_DEFAULT_IDLE_TIMEOUT_MS,
  WEBAUTHN_CHALLENGE_MAX_TTL_MS,
} from '@patchplane/domain/authority'
import {
  AttemptId,
  CommandId,
  CommitSha,
  DecisionId,
  HumanAttestedActionCategory,
  InstallationId,
  InterfaceSurface,
  makeChangeRequestKey,
  McpGrantId,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import { ChangeRequestEntityLive } from './ChangeRequestEntityLive.ts'
import { OrganizationInboxEntityLive } from './OrganizationInboxEntityLive.ts'
import {
  AuthorityServiceLive,
  DefaultAuthorityPolicyConfigLayer,
} from '../services/AuthorityService.ts'
import { makeInMemoryAuthorityStore } from '../testing/InMemoryAuthorityStore.ts'

const DIGEST_A = Sha256Hex.make(Str.repeat(64)('a'))
const DIGEST_B = Sha256Hex.make(Str.repeat(64)('b'))
const HEAD_SHA_1 = CommitSha.make(Str.repeat(40)('1'))
const HEAD_SHA_2 = CommitSha.make(Str.repeat(40)('2'))

const ForbiddenMcpConfigKey = Schema.Literals([
  'approval_policy',
  'budget_ceiling',
  'log_retention_days',
  'sandbox_egress_allowlist',
  'extension_activation',
  'acceptance_requirements',
])

const SafeSegment = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{3,16}$/),
)

const extractTypedFailure = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (!Exit.isFailure(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success
  }
  return undefined
}

type InMemoryStoreHandle = Effect.Success<typeof makeInMemoryAuthorityStore>

class TestStoreControl extends Context.Service<
  TestStoreControl,
  InMemoryStoreHandle
>()('@patchplane/core/entities/ChangeRequestEntity.test/TestStoreControl') {}

const StoreAndControlLayer = makeInMemoryAuthorityStore.pipe(
  Effect.map((handle) =>
    Layer.mergeAll(handle.layer, Layer.succeed(TestStoreControl, handle)),
  ),
  Layer.unwrap,
)

const SharedClusterTestLayer = Layer.mergeAll(
  ChangeRequestEntityLive,
  OrganizationInboxEntityLive,
).pipe(
  Layer.provide(AuthorityServiceLive),
  Layer.provide(DefaultAuthorityPolicyConfigLayer),
  Layer.provideMerge(StoreAndControlLayer),
  Layer.provideMerge(SecureRandom.layerWebCrypto),
  Layer.provideMerge(TestRunner.layer),
)

describe('Phase 1 ChangeRequestEntity & OrganizationInboxEntity Properties & Scenarios', () => {
  layer(SharedClusterTestLayer, { excludeTestServices: true })((it) => {
    it.effect.prop(
      'enforces the Interface Parity Contract across all 7 human-attested categories and all 4 surfaces, never completes on bearer alone, commits with canonical WebAuthn proof, and rejects replay',
      {
        category: HumanAttestedActionCategory,
        surface: InterfaceSurface,
      },
      ({ category, surface }) =>
        Effect.gen(function* () {
          const store = yield* TestStoreControl
          const random = yield* SecureRandom.SecureRandom
          const runId = yield* random.uuidV7()
          const nowMs = yield* Clock.currentTimeMillis
          const orgId = OrganizationId.make(`org_${runId}`)
          const repoId = RepositoryNodeId.make(`R_${runId}`)
          const initiatorUserId = UserId.make(`usr_init_${runId}`)
          const confirmingUserId = UserId.make(`usr_confirm_${runId}`)
          const crKey = makeChangeRequestKey({
            organizationId: orgId,
            installationId: InstallationId.make('1001'),
            repositoryNodeId: repoId,
            pullRequestNumber: PullRequestNumber.make(7),
          })
          const commandId = CommandId.make(`cmd_${runId}`)
          const challengeId = WebAuthnChallengeId.make(`chl_${runId}`)
          const credentialId = WebAuthnCredentialId.make(`cred_${runId}`)
          const expiresAtMs = nowMs + 60_000
          const nonce = `nonce_${runId}`
          const expectedDigest = computeWebAuthnChallengeDigest({
            commandId,
            actionKind: category,
            expectedDecisionVersion: 0,
            proposalVersionDigest: DIGEST_A,
            actorUserId: confirmingUserId,
            changeRequestKey: crKey,
            nonce,
            expiresAtMs,
          })

          yield* store.setRepoPermission({
            organizationId: orgId,
            repositoryNodeId: repoId,
            userId: initiatorUserId,
            permission: 'maintain',
            verifiedAtMs: nowMs,
          })
          yield* store.setRepoPermission({
            organizationId: orgId,
            repositoryNodeId: repoId,
            userId: confirmingUserId,
            permission: 'admin',
            verifiedAtMs: nowMs,
          })
          yield* store.putCommand({
            commandId,
            decisionId: DecisionId.make(`dec_${runId}`),
            organizationId: orgId,
            changeRequestKey: crKey,
            actionKind: category,
            status: 'queued',
            actor: {
              userId: initiatorUserId,
              organizationId: orgId,
              surface,
            },
            expectedDecisionVersion: 0,
            proposalVersionDigest: DIGEST_A,
            permissionLevel: 'maintain',
            permissionVerifiedAtMs: nowMs,
            createdAtMs: nowMs,
          })
          yield* store.putWebAuthnCredential({
            credentialId,
            organizationId: orgId,
            userId: confirmingUserId,
            rpId: 'inbox.patchplane.dev',
            publicKey: new Uint8Array([0xa5, 0x01, 0x02]),
            signCount: 0,
          })
          yield* store.putWebAuthnChallenge({
            challenge: {
              challengeId,
              organizationId: orgId,
              changeRequestKey: crKey,
              commandId,
              actorUserId: confirmingUserId,
              rpId: 'inbox.patchplane.dev',
              nonce,
              expectedDigest,
              createdAtMs: nowMs,
              expiresAtMs,
            },
            proof: {
              challengeId,
              credentialId,
              rpId: 'inbox.patchplane.dev',
              userVerified: true,
              signCount: 0,
              presentedDigest: expectedDigest,
            },
          })

          const makeCrClient = yield* ChangeRequestEntity.client
          const client = makeCrClient(crKey)

          if (!isSurfaceAllowedToInitiate({ actionKind: category, surface })) {
            const forbiddenExit = yield* Effect.exit(
              client.ExecuteCommand({
                commandId,
                organizationId: orgId,
              }),
            )
            const err = extractTypedFailure(forbiddenExit)
            expect(err?._tag).toBe('AuthorizationDeniedError')
            if (err?._tag === 'AuthorizationDeniedError') {
              expect(err.reason).toBe('surface_action_forbidden')
              expect(err.surface).toBe(surface)
            }
            return
          }

          const initiated = yield* client.ExecuteCommand({
            commandId,
            organizationId: orgId,
          })
          const receiptsBefore = yield* store.listReceipts
          const orgReceiptsBefore = Arr.filter(
            receiptsBefore,
            (r) => r.organizationId === orgId,
          )

          const confirmed = yield* client.ConfirmHumanAttestedDecision({
            commandId,
            organizationId: orgId,
            confirmingUserId,
            webauthnChallengeId: challengeId,
          })

          const replayExit = yield* Effect.exit(
            client.ConfirmHumanAttestedDecision({
              commandId,
              organizationId: orgId,
              confirmingUserId,
              webauthnChallengeId: challengeId,
            }),
          )
          const receiptsAfter = yield* store.listReceipts
          const orgReceiptsAfter = Arr.filter(
            receiptsAfter,
            (r) => r.organizationId === orgId,
          )

          expect(initiated.status).toBe('pending_webauthn')
          expect(initiated.authorizationReceiptId).toBeUndefined()
          expect(orgReceiptsBefore.length).toBe(0)

          expect(confirmed.status).toBe('approved')
          expect(confirmed.decisionVersion).toBe(1)
          expect(orgReceiptsAfter.length).toBe(1)
          expect(orgReceiptsAfter[0]?.webauthnChallengeId).toBe(challengeId)
          expect(orgReceiptsAfter[0]?.surface).toBe('web_inbox')
          expect(orgReceiptsAfter[0]?.actorUserId).toBe(confirmingUserId)

          const replayErr = extractTypedFailure(replayExit)
          expect(replayErr?._tag).toBe('AuthorizationDeniedError')
          if (replayErr?._tag === 'AuthorizationDeniedError') {
            expect(replayErr.reason).toBe('command_not_pending')
          }
        }),
      { arbitrary: { runs: 40 } },
    )

    it.effect.prop(
      'rejects every forbidden non-allowlisted config key on delegated MCP updates with disallowed_config_key',
      {
        forbiddenKey: ForbiddenMcpConfigKey,
        orgSuffix: SafeSegment,
      },
      ({ forbiddenKey, orgSuffix }) =>
        Effect.gen(function* () {
          const store = yield* TestStoreControl
          const random = yield* SecureRandom.SecureRandom
          const runId = yield* random.uuidV7()
          const nowMs = yield* Clock.currentTimeMillis
          const orgId = OrganizationId.make(`org_${orgSuffix}_${runId}`)
          const repoId = RepositoryNodeId.make(`R_mcp_${runId}`)
          const userId = UserId.make(`usr_${runId}`)
          const grantId = McpGrantId.make(`grant_${runId}`)
          const crKey = makeChangeRequestKey({
            organizationId: orgId,
            installationId: InstallationId.make('2002'),
            repositoryNodeId: repoId,
            pullRequestNumber: PullRequestNumber.make(11),
          })
          const commandId = CommandId.make(`cmd_mcp_${runId}`)

          yield* store.setRepoPermission({
            organizationId: orgId,
            repositoryNodeId: repoId,
            userId,
            permission: 'write',
            verifiedAtMs: nowMs,
          })
          yield* store.putMcpGrant({
            grantId,
            organizationId: orgId,
            repositoryNodeId: repoId,
            changeRequestKey: crKey,
            grantedByUserId: userId,
            oauthClientId: 'client_mcp',
            tokenId: 'tok_1',
            allowedKeys: ['report_verbosity'],
            maxCalls: 5,
            usedCalls: 0,
            idleTimeoutMs: MCP_GRANT_DEFAULT_IDLE_TIMEOUT_MS,
            expiresAtMs: nowMs + 60_000,
            idleExpiresAtMs: nowMs + 60_000,
          })
          yield* store.putCommand({
            commandId,
            decisionId: DecisionId.make(`dec_${runId}`),
            organizationId: orgId,
            changeRequestKey: crKey,
            actionKind: 'delegated_config_update',
            status: 'queued',
            actor: {
              userId,
              organizationId: orgId,
              surface: 'mcp',
              oauthClientId: 'client_mcp',
              tokenId: 'tok_1',
              mcpGrantId: grantId,
            },
            expectedDecisionVersion: 0,
            proposalVersionDigest: DIGEST_A,
            configKey: forbiddenKey,
            permissionLevel: 'write',
            permissionVerifiedAtMs: nowMs,
            createdAtMs: nowMs,
          })

          const makeCrClient = yield* ChangeRequestEntity.client
          const exit = yield* Effect.exit(
            makeCrClient(crKey).ExecuteCommand({
              commandId,
              organizationId: orgId,
            }),
          )

          const err = extractTypedFailure(exit)
          expect(err?._tag).toBe('AuthorizationDeniedError')
          if (err?._tag === 'AuthorizationDeniedError') {
            expect(err.reason).toBe('disallowed_config_key')
            expect(err.surface).toBe('mcp')
          }
        }),
      { arbitrary: { runs: 15 } },
    )

    it.effect.prop(
      'rejects cross-tenant entity addressing whenever payload organizationId disagrees with the composite entity key',
      {
        entityOrgSuffix: SafeSegment,
        attackerOrgSuffix: SafeSegment,
      },
      ({ entityOrgSuffix, attackerOrgSuffix }) =>
        Effect.gen(function* () {
          if (entityOrgSuffix === attackerOrgSuffix) {
            return
          }
          const store = yield* TestStoreControl
          const random = yield* SecureRandom.SecureRandom
          const runId = yield* random.uuidV7()
          const nowMs = yield* Clock.currentTimeMillis
          const entityOrgId = OrganizationId.make(
            `org_${entityOrgSuffix}_${runId}`,
          )
          const attackerOrgId = OrganizationId.make(
            `org_${attackerOrgSuffix}_${runId}`,
          )
          const repoId = RepositoryNodeId.make(`R_tenant_${runId}`)
          const userId = UserId.make(`usr_attacker_${runId}`)
          const crKey = makeChangeRequestKey({
            organizationId: entityOrgId,
            installationId: InstallationId.make('3003'),
            repositoryNodeId: repoId,
            pullRequestNumber: PullRequestNumber.make(9),
          })
          const commandId = CommandId.make(`cmd_xtenant_${runId}`)

          yield* store.setRepoPermission({
            organizationId: attackerOrgId,
            repositoryNodeId: repoId,
            userId,
            permission: 'admin',
            verifiedAtMs: nowMs,
          })
          yield* store.putCommand({
            commandId,
            decisionId: DecisionId.make(`dec_${runId}`),
            organizationId: attackerOrgId,
            changeRequestKey: crKey,
            actionKind: 'requirement_approval',
            status: 'queued',
            actor: {
              userId,
              organizationId: attackerOrgId,
              surface: 'cli',
            },
            expectedDecisionVersion: 0,
            proposalVersionDigest: DIGEST_A,
            permissionLevel: 'admin',
            permissionVerifiedAtMs: nowMs,
            createdAtMs: nowMs,
          })

          const makeCrClient = yield* ChangeRequestEntity.client
          const exit = yield* Effect.exit(
            makeCrClient(crKey).ExecuteCommand({
              commandId,
              organizationId: attackerOrgId,
            }),
          )

          const err = extractTypedFailure(exit)
          expect(err?._tag).toBe('AuthorizationDeniedError')
          if (err?._tag === 'AuthorizationDeniedError') {
            expect(err.reason).toBe('tenant_mismatch')
          }
        }),
      { arbitrary: { runs: 15 } },
    )

    it.effect(
      'Given a ChangeRequestEntity and OrganizationInboxEntity on TestRunner, When an MCP agent initiates requirement_approval, a maintainer confirms via WebAuthn L3 synced passkey, and subscribers lose TTL freshness or are revoked, Then inbox events fan out monotonically by repo permission and evict both TTL-expired and revoked subscribers',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'an organization with two repositories, an MCP-initiated requirement approval command, a synced passkey WebAuthn proof, and subscribers',
              Effect.gen(function* () {
                const store = yield* TestStoreControl
                const nowMs = yield* Clock.currentTimeMillis
                const orgId = OrganizationId.make('org_acme_fanout')
                const repoA = RepositoryNodeId.make('R_repo_A')
                const repoB = RepositoryNodeId.make('R_repo_B')
                const maintainer = UserId.make('usr_alice')
                const outsider = UserId.make('usr_bob')
                const staleUser = UserId.make('usr_stale')
                const crKey = makeChangeRequestKey({
                  organizationId: orgId,
                  installationId: InstallationId.make('4004'),
                  repositoryNodeId: repoA,
                  pullRequestNumber: PullRequestNumber.make(42),
                })
                const commandId = CommandId.make('cmd_req_approve_42')
                const challengeId = WebAuthnChallengeId.make('chl_synced_42')
                const credentialId = WebAuthnCredentialId.make('cred_synced_42')
                const expiresAtMs = nowMs + 60_000
                const nonce = 'nonce_synced_42'
                const expectedDigest = computeWebAuthnChallengeDigest({
                  commandId,
                  actionKind: 'requirement_approval',
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_A,
                  actorUserId: maintainer,
                  changeRequestKey: crKey,
                  nonce,
                  expiresAtMs,
                })

                yield* store.setRepoPermission({
                  organizationId: orgId,
                  repositoryNodeId: repoA,
                  userId: maintainer,
                  permission: 'admin',
                  verifiedAtMs: nowMs,
                })
                yield* store.setRepoPermission({
                  organizationId: orgId,
                  repositoryNodeId: repoB,
                  userId: outsider,
                  permission: 'read',
                  verifiedAtMs: nowMs,
                })
                yield* store.setRepoPermission({
                  organizationId: orgId,
                  repositoryNodeId: repoA,
                  userId: staleUser,
                  permission: 'read',
                  verifiedAtMs: nowMs - 60_000,
                })
                yield* store.putCommand({
                  commandId,
                  decisionId: DecisionId.make('dec_42'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'requirement_approval',
                  status: 'queued',
                  actor: {
                    userId: maintainer,
                    organizationId: orgId,
                    surface: 'mcp',
                  },
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_A,
                  permissionLevel: 'admin',
                  permissionVerifiedAtMs: nowMs,
                  createdAtMs: nowMs,
                })
                yield* store.putWebAuthnCredential({
                  credentialId,
                  organizationId: orgId,
                  userId: maintainer,
                  rpId: 'inbox.patchplane.dev',
                  publicKey: new Uint8Array([0xa5, 0x01, 0x02]),
                  signCount: 0,
                })
                yield* store.putWebAuthnChallenge({
                  challenge: {
                    challengeId,
                    organizationId: orgId,
                    changeRequestKey: crKey,
                    commandId,
                    actorUserId: maintainer,
                    rpId: 'inbox.patchplane.dev',
                    nonce,
                    expectedDigest,
                    createdAtMs: nowMs,
                    expiresAtMs,
                  },
                  proof: {
                    challengeId,
                    credentialId,
                    rpId: 'inbox.patchplane.dev',
                    userVerified: true,
                    signCount: 0,
                    presentedDigest: expectedDigest,
                  },
                })

                return {
                  orgId,
                  crKey,
                  maintainer,
                  outsider,
                  staleUser,
                  commandId,
                  challengeId,
                }
              }),
            )

            const result = yield* when(
              'ExecuteCommand initiates pending_webauthn, ConfirmHumanAttestedDecision commits via WebAuthn, inbox events are polled, and the maintainer is revoked',
              Effect.gen(function* () {
                const makeCrClient = yield* ChangeRequestEntity.client
                const makeInboxClient = yield* OrganizationInboxEntity.client
                const crClient = makeCrClient(setup.crKey)
                const inboxClient = makeInboxClient(setup.orgId)

                const initiated = yield* crClient.ExecuteCommand({
                  commandId: setup.commandId,
                  organizationId: setup.orgId,
                })
                const confirmed = yield* crClient.ConfirmHumanAttestedDecision({
                  commandId: setup.commandId,
                  organizationId: setup.orgId,
                  confirmingUserId: setup.maintainer,
                  webauthnChallengeId: setup.challengeId,
                })

                const maintainerFeed = yield* inboxClient.GetFilteredEvents({
                  organizationId: setup.orgId,
                  actorUserId: setup.maintainer,
                  sinceVersion: 0,
                })
                const outsiderFeed = yield* inboxClient.GetFilteredEvents({
                  organizationId: setup.orgId,
                  actorUserId: setup.outsider,
                  sinceVersion: 0,
                })
                const staleFeed = yield* inboxClient.GetFilteredEvents({
                  organizationId: setup.orgId,
                  actorUserId: setup.staleUser,
                  sinceVersion: 99,
                })

                yield* inboxClient.RevokeSubscriberAccess({
                  organizationId: setup.orgId,
                  actorUserId: setup.maintainer,
                  reason: 'github_member_revoked',
                })
                const afterRevocation = yield* inboxClient.GetFilteredEvents({
                  organizationId: setup.orgId,
                  actorUserId: setup.maintainer,
                  sinceVersion: 0,
                })

                return {
                  initiated,
                  confirmed,
                  maintainerFeed,
                  outsiderFeed,
                  staleFeed,
                  afterRevocation,
                }
              }),
            )

            yield* then(
              'authorized maintainer sees monotonic pending+committed events, outsider without repo A permission sees zero events, stale TTL user is evicted even with zero new events, and revoked subscriber is evicted',
              Effect.sync(() => {
                expect(result.initiated.status).toBe('pending_webauthn')
                expect(result.confirmed.status).toBe('approved')
                expect(result.confirmed.decisionVersion).toBe(1)

                expect(result.maintainerFeed.evicted).toBe(false)
                expect(
                  Arr.map(result.maintainerFeed.events, (e) => e.eventType),
                ).toEqual(['decision_pending', 'decision_committed'])
                expect(result.maintainerFeed.events[0]?.inboxVersion).toBe(1)
                expect(result.maintainerFeed.events[1]?.inboxVersion).toBe(2)

                expect(result.outsiderFeed.evicted).toBe(false)
                expect(result.outsiderFeed.events).toEqual([])

                expect(result.staleFeed.evicted).toBe(true)
                expect(result.staleFeed.events).toEqual([])

                expect(result.afterRevocation.evicted).toBe(true)
                expect(result.afterRevocation.events).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a ChangeRequestEntity with an active attempt and a hardware WebAuthn key, When concurrent attempts, post-completion retries, signCount rollbacks, over-TTL challenges, and fail-open MCP grants are attempted, Then every security invariant fails closed with its exact typed reason',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'a ChangeRequestEntity, hardware WebAuthn key at signCount 5, attempt commands, over-TTL challenge, and MCP grant missing oauthClientId/tokenId',
              Effect.gen(function* () {
                const store = yield* TestStoreControl
                const nowMs = yield* Clock.currentTimeMillis
                const orgId = OrganizationId.make('org_fenced_hw')
                const repoId = RepositoryNodeId.make('R_fenced_1')
                const userId = UserId.make('usr_hw')
                const crKey = makeChangeRequestKey({
                  organizationId: orgId,
                  installationId: InstallationId.make('5005'),
                  repositoryNodeId: repoId,
                  pullRequestNumber: PullRequestNumber.make(99),
                })
                const startCmd1 = CommandId.make('cmd_start_99_1')
                const startCmd2 = CommandId.make('cmd_start_99_2')
                const startCmd3 = CommandId.make('cmd_start_99_3')
                const waiverCmdId = CommandId.make('cmd_waiver_99')
                const ttlWaiverCmdId = CommandId.make('cmd_waiver_ttl_99')
                const mcpNoClientCmdId = CommandId.make('cmd_mcp_noclient_99')
                const githubConfigCmdId = CommandId.make('cmd_gh_cfg_99')
                const challengeId = WebAuthnChallengeId.make('chl_cloned_99')
                const overTtlChallengeId =
                  WebAuthnChallengeId.make('chl_overttl_99')
                const credentialId = WebAuthnCredentialId.make('cred_yubikey_5')
                const grantId = McpGrantId.make('grant_hw_99')

                yield* store.setRepoPermission({
                  organizationId: orgId,
                  repositoryNodeId: repoId,
                  userId,
                  permission: 'write',
                  verifiedAtMs: nowMs,
                })

                for (const cid of [startCmd1, startCmd2, startCmd3]) {
                  yield* store.putCommand({
                    commandId: cid,
                    decisionId: DecisionId.make(`dec_${cid}`),
                    organizationId: orgId,
                    changeRequestKey: crKey,
                    actionKind: 'start_verification_attempt',
                    status: 'queued',
                    actor: {
                      userId,
                      organizationId: orgId,
                      surface: 'github',
                    },
                    expectedDecisionVersion: 0,
                    proposalVersionDigest: DIGEST_A,
                    permissionLevel: 'write',
                    permissionVerifiedAtMs: nowMs,
                    createdAtMs: nowMs,
                  })
                }

                yield* store.putCommand({
                  commandId: waiverCmdId,
                  decisionId: DecisionId.make('dec_waiver'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'waiver',
                  status: 'pending_webauthn',
                  actor: {
                    userId,
                    organizationId: orgId,
                    surface: 'web_inbox',
                  },
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_B,
                  permissionLevel: 'write',
                  permissionVerifiedAtMs: nowMs,
                  createdAtMs: nowMs,
                })
                yield* store.putCommand({
                  commandId: ttlWaiverCmdId,
                  decisionId: DecisionId.make('dec_waiver_ttl'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'waiver',
                  status: 'pending_webauthn',
                  actor: {
                    userId,
                    organizationId: orgId,
                    surface: 'web_inbox',
                  },
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_B,
                  permissionLevel: 'write',
                  permissionVerifiedAtMs: nowMs,
                  createdAtMs: nowMs,
                })
                yield* store.putMcpGrant({
                  grantId,
                  organizationId: orgId,
                  repositoryNodeId: repoId,
                  changeRequestKey: crKey,
                  grantedByUserId: userId,
                  oauthClientId: 'oauth_strict_client',
                  tokenId: 'tok_strict_1',
                  allowedKeys: ['report_verbosity'],
                  maxCalls: 5,
                  usedCalls: 0,
                  idleTimeoutMs: MCP_GRANT_DEFAULT_IDLE_TIMEOUT_MS,
                  expiresAtMs: nowMs + 60_000,
                  idleExpiresAtMs: nowMs + 60_000,
                })
                yield* store.putCommand({
                  commandId: mcpNoClientCmdId,
                  decisionId: DecisionId.make('dec_mcp_noclient'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'delegated_config_update',
                  status: 'queued',
                  actor: {
                    userId,
                    organizationId: orgId,
                    surface: 'mcp',
                    mcpGrantId: grantId,
                  },
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_A,
                  configKey: 'report_verbosity',
                  permissionLevel: 'write',
                  permissionVerifiedAtMs: nowMs,
                  createdAtMs: nowMs,
                })
                yield* store.putCommand({
                  commandId: githubConfigCmdId,
                  decisionId: DecisionId.make('dec_gh_cfg'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'delegated_config_update',
                  status: 'queued',
                  actor: {
                    userId,
                    organizationId: orgId,
                    surface: 'github',
                  },
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_A,
                  configKey: 'report_verbosity',
                  permissionLevel: 'write',
                  permissionVerifiedAtMs: nowMs,
                  createdAtMs: nowMs,
                })
                yield* store.putWebAuthnCredential({
                  credentialId,
                  organizationId: orgId,
                  userId,
                  rpId: 'inbox.patchplane.dev',
                  publicKey: new Uint8Array([0xa5, 0x01, 0x02]),
                  signCount: 5,
                })
                const clonedExpiresAt = nowMs + 60_000
                const clonedNonce = 'nonce_cloned_99'
                const clonedDigest = computeWebAuthnChallengeDigest({
                  commandId: waiverCmdId,
                  actionKind: 'waiver',
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_B,
                  actorUserId: userId,
                  changeRequestKey: crKey,
                  nonce: clonedNonce,
                  expiresAtMs: clonedExpiresAt,
                })
                yield* store.putWebAuthnChallenge({
                  challenge: {
                    challengeId,
                    organizationId: orgId,
                    changeRequestKey: crKey,
                    commandId: waiverCmdId,
                    actorUserId: userId,
                    rpId: 'inbox.patchplane.dev',
                    nonce: clonedNonce,
                    expectedDigest: clonedDigest,
                    createdAtMs: nowMs,
                    expiresAtMs: clonedExpiresAt,
                  },
                  proof: {
                    challengeId,
                    credentialId,
                    rpId: 'inbox.patchplane.dev',
                    userVerified: true,
                    signCount: 5,
                    presentedDigest: clonedDigest,
                  },
                })
                const overTtlExpiresAt =
                  nowMs + WEBAUTHN_CHALLENGE_MAX_TTL_MS + 10_000
                const overTtlNonce = 'nonce_overttl_99'
                const overTtlDigest = computeWebAuthnChallengeDigest({
                  commandId: ttlWaiverCmdId,
                  actionKind: 'waiver',
                  expectedDecisionVersion: 0,
                  proposalVersionDigest: DIGEST_B,
                  actorUserId: userId,
                  changeRequestKey: crKey,
                  nonce: overTtlNonce,
                  expiresAtMs: overTtlExpiresAt,
                })
                yield* store.putWebAuthnChallenge({
                  challenge: {
                    challengeId: overTtlChallengeId,
                    organizationId: orgId,
                    changeRequestKey: crKey,
                    commandId: ttlWaiverCmdId,
                    actorUserId: userId,
                    rpId: 'inbox.patchplane.dev',
                    nonce: overTtlNonce,
                    expectedDigest: overTtlDigest,
                    createdAtMs: nowMs,
                    expiresAtMs: overTtlExpiresAt,
                  },
                  proof: {
                    challengeId: overTtlChallengeId,
                    credentialId,
                    rpId: 'inbox.patchplane.dev',
                    userVerified: true,
                    signCount: 6,
                    presentedDigest: overTtlDigest,
                  },
                })

                return {
                  store,
                  orgId,
                  userId,
                  crKey,
                  startCmd1,
                  startCmd2,
                  startCmd3,
                  waiverCmdId,
                  ttlWaiverCmdId,
                  mcpNoClientCmdId,
                  githubConfigCmdId,
                  challengeId,
                  overTtlChallengeId,
                }
              }),
            )

            const outcome = yield* when(
              'attempts, snapshot reads, cloned key, over-TTL challenge, missing oauthClientId MCP grant, and GitHub delegated config are exercised',
              Effect.gen(function* () {
                const makeCrClient = yield* ChangeRequestEntity.client
                const makeInboxClient = yield* OrganizationInboxEntity.client
                const client = makeCrClient(setup.crKey)
                const inboxClient = makeInboxClient(setup.orgId)

                const first = yield* client.StartVerificationAttempt({
                  commandId: setup.startCmd1,
                  organizationId: setup.orgId,
                  attemptId: AttemptId.make('att_1'),
                  headSha: HEAD_SHA_1,
                  tarballSha256: DIGEST_A,
                })

                const concurrentExit = yield* Effect.exit(
                  client.StartVerificationAttempt({
                    commandId: setup.startCmd2,
                    organizationId: setup.orgId,
                    attemptId: AttemptId.make('att_2'),
                    headSha: HEAD_SHA_2,
                    tarballSha256: DIGEST_B,
                  }),
                )

                yield* setup.store.completeAttempt({
                  organizationId: setup.orgId,
                  changeRequestKey: setup.crKey,
                  attemptId: AttemptId.make('att_1'),
                  status: 'passed',
                })

                const snapshotAfterComplete = yield* client.GetSnapshot({
                  organizationId: setup.orgId,
                  actorUserId: setup.userId,
                  surface: 'cli',
                })

                const nextAttempt = yield* client.StartVerificationAttempt({
                  commandId: setup.startCmd3,
                  organizationId: setup.orgId,
                  attemptId: AttemptId.make('att_3'),
                  headSha: HEAD_SHA_2,
                  tarballSha256: DIGEST_B,
                })

                const inboxAfterAttempt = yield* inboxClient.GetFilteredEvents({
                  organizationId: setup.orgId,
                  actorUserId: setup.userId,
                  sinceVersion: 0,
                })

                const clonedKeyExit = yield* Effect.exit(
                  client.ConfirmHumanAttestedDecision({
                    commandId: setup.waiverCmdId,
                    organizationId: setup.orgId,
                    confirmingUserId: setup.userId,
                    webauthnChallengeId: setup.challengeId,
                  }),
                )

                const overTtlExit = yield* Effect.exit(
                  client.ConfirmHumanAttestedDecision({
                    commandId: setup.ttlWaiverCmdId,
                    organizationId: setup.orgId,
                    confirmingUserId: setup.userId,
                    webauthnChallengeId: setup.overTtlChallengeId,
                  }),
                )

                const mcpNoClientExit = yield* Effect.exit(
                  client.ExecuteCommand({
                    commandId: setup.mcpNoClientCmdId,
                    organizationId: setup.orgId,
                  }),
                )

                const githubCfgExit = yield* Effect.exit(
                  client.ExecuteCommand({
                    commandId: setup.githubConfigCmdId,
                    organizationId: setup.orgId,
                  }),
                )

                return {
                  first,
                  concurrentExit,
                  snapshotAfterComplete,
                  nextAttempt,
                  inboxAfterAttempt,
                  clonedKeyExit,
                  overTtlExit,
                  mcpNoClientExit,
                  githubCfgExit,
                }
              }),
            )

            yield* then(
              'generation fencing, snapshot activeAttempt filtering, inbox attemptGeneration separation, signCount rollback, challenge TTL cap, MCP fail-closed 7-tuple, and GitHub parity denial all enforce exact typed errors',
              Effect.sync(() => {
                expect(outcome.first.generation).toBe(1)
                const conflictErr = extractTypedFailure(outcome.concurrentExit)
                expect(conflictErr?._tag).toBe('ActiveAttemptConflictError')

                expect(
                  outcome.snapshotAfterComplete.activeAttempt,
                ).toBeUndefined()
                expect(outcome.nextAttempt.generation).toBe(2)

                const latestEvt = Arr.last(outcome.inboxAfterAttempt.events)
                expect(latestEvt._tag).toBe('Some')
                if (latestEvt._tag === 'Some') {
                  expect(latestEvt.value.decisionVersion).toBe(0)
                  expect(latestEvt.value.attemptGeneration).toBe(2)
                }

                const clonedErr = extractTypedFailure(outcome.clonedKeyExit)
                expect(clonedErr?._tag).toBe('AuthorizationDeniedError')
                if (clonedErr?._tag === 'AuthorizationDeniedError') {
                  expect(clonedErr.reason).toBe('webauthn_sign_count_rollback')
                }

                const ttlErr = extractTypedFailure(outcome.overTtlExit)
                expect(ttlErr?._tag).toBe('AuthorizationDeniedError')
                if (ttlErr?._tag === 'AuthorizationDeniedError') {
                  expect(ttlErr.reason).toBe('challenge_ttl_exceeded')
                }

                const mcpErr = extractTypedFailure(outcome.mcpNoClientExit)
                expect(mcpErr?._tag).toBe('AuthorizationDeniedError')
                if (mcpErr?._tag === 'AuthorizationDeniedError') {
                  expect(mcpErr.reason).toBe('grant_scope_mismatch')
                }

                const ghErr = extractTypedFailure(outcome.githubCfgExit)
                expect(ghErr?._tag).toBe('AuthorizationDeniedError')
                if (ghErr?._tag === 'AuthorizationDeniedError') {
                  expect(ghErr.reason).toBe('surface_action_forbidden')
                }
              }),
            )
          }),
        ),
    )
  })
})
