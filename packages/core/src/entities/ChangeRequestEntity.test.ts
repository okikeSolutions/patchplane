import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import { TestRunner } from 'effect/cluster'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  ChangeRequestEntity,
  OrganizationInboxEntity,
} from '@patchplane/contracts/cluster'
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
  'sandbox_egress_allowlist',
  'extension_activation',
  'acceptance_requirements',
])

const SafeSegment = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{3,16}$/),
)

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
      'never completes any human-attested action on a bearer credential alone across all 7 categories and all 4 interfaces, commits with valid WebAuthn, and rejects challenge replay',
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
          const userId = UserId.make(`usr_${runId}`)
          const crKey = makeChangeRequestKey({
            organizationId: orgId,
            installationId: InstallationId.make('1001'),
            repositoryNodeId: repoId,
            pullRequestNumber: PullRequestNumber.make(7),
          })
          const commandId = CommandId.make(`cmd_${runId}`)
          const challengeId = WebAuthnChallengeId.make(`chl_${runId}`)
          const credentialId = WebAuthnCredentialId.make(`cred_${runId}`)

          yield* store.setRepoPermission({
            organizationId: orgId,
            repositoryNodeId: repoId,
            userId,
            permission: 'maintain',
            verifiedAtMs: nowMs,
          })
          yield* store.putCommand({
            commandId,
            decisionId: DecisionId.make(`dec_${runId}`),
            organizationId: orgId,
            changeRequestKey: crKey,
            actionKind: category,
            actor: {
              userId,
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
            userId,
            rpId: 'inbox.patchplane.dev',
            signCount: 0,
          })
          yield* store.putWebAuthnChallenge({
            challenge: {
              challengeId,
              organizationId: orgId,
              changeRequestKey: crKey,
              commandId,
              actorUserId: userId,
              rpId: 'inbox.patchplane.dev',
              expectedDigest: DIGEST_A,
              expiresAtMs: nowMs + 60_000,
            },
            proof: {
              challengeId,
              credentialId,
              rpId: 'inbox.patchplane.dev',
              userVerified: true,
              signCount: 0,
              presentedDigest: DIGEST_A,
            },
          })

          const makeCrClient = yield* ChangeRequestEntity.client
          const client = makeCrClient(crKey)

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
            webauthnChallengeId: challengeId,
          })

          const replayExit = yield* Effect.exit(
            client.ConfirmHumanAttestedDecision({
              commandId,
              organizationId: orgId,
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

          expect(Exit.isFailure(replayExit)).toBe(true)
        }),
      { arbitrary: { runs: 40 } },
    )

    it.effect.prop(
      'rejects every forbidden non-allowlisted config key on delegated MCP updates',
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
            expiresAtMs: nowMs + 60_000,
            idleExpiresAtMs: nowMs + 60_000,
          })
          yield* store.putCommand({
            commandId,
            decisionId: DecisionId.make(`dec_${runId}`),
            organizationId: orgId,
            changeRequestKey: crKey,
            actionKind: 'delegated_config_update',
            actor: {
              userId,
              organizationId: orgId,
              surface: 'mcp',
              oauthClientId: 'client_mcp',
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

          expect(Exit.isFailure(exit)).toBe(true)
        }),
      { arbitrary: { runs: 30 } },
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

          expect(Exit.isFailure(exit)).toBe(true)
        }),
      { arbitrary: { runs: 30 } },
    )

    it.effect(
      'Given a ChangeRequestEntity and OrganizationInboxEntity on TestRunner, When an MCP agent initiates requirement_approval, a maintainer confirms via WebAuthn L3 synced passkey, and a subscriber is revoked, Then inbox events fan out monotonically by repo permission and evict the revoked subscriber',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'an organization with two repositories, an MCP-initiated requirement approval command, a synced passkey WebAuthn proof, and two subscribers',
              Effect.gen(function* () {
                const store = yield* TestStoreControl
                const nowMs = yield* Clock.currentTimeMillis
                const orgId = OrganizationId.make('org_acme_fanout')
                const repoA = RepositoryNodeId.make('R_repo_A')
                const repoB = RepositoryNodeId.make('R_repo_B')
                const maintainer = UserId.make('usr_alice')
                const outsider = UserId.make('usr_bob')
                const crKey = makeChangeRequestKey({
                  organizationId: orgId,
                  installationId: InstallationId.make('4004'),
                  repositoryNodeId: repoA,
                  pullRequestNumber: PullRequestNumber.make(42),
                })
                const commandId = CommandId.make('cmd_req_approve_42')
                const challengeId = WebAuthnChallengeId.make('chl_synced_42')
                const credentialId = WebAuthnCredentialId.make('cred_synced_42')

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
                yield* store.putCommand({
                  commandId,
                  decisionId: DecisionId.make('dec_42'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'requirement_approval',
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
                    expectedDigest: DIGEST_A,
                    expiresAtMs: nowMs + 60_000,
                  },
                  proof: {
                    challengeId,
                    credentialId,
                    rpId: 'inbox.patchplane.dev',
                    userVerified: true,
                    signCount: 0,
                    presentedDigest: DIGEST_A,
                  },
                })

                return {
                  orgId,
                  crKey,
                  maintainer,
                  outsider,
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
                  afterRevocation,
                }
              }),
            )

            yield* then(
              'authorized maintainer sees monotonic pending+committed events, outsider without repo A permission sees zero events, and revoked subscriber is evicted',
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

                expect(result.afterRevocation.evicted).toBe(true)
                expect(result.afterRevocation.events).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a ChangeRequestEntity with an active attempt and a hardware WebAuthn key with non-zero signCount, When a concurrent attempt runs, then completes and re-runs, and a cloned hardware key replays a non-increasing signCount, Then concurrent attempt is blocked, post-completion bumps generation to 2, and cloned key is rejected',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'a ChangeRequestEntity, an authorized maintainer with a hardware WebAuthn credential at signCount 5, and attempt + waiver commands',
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
                const startCmdId = CommandId.make('cmd_start_99')
                const waiverCmdId = CommandId.make('cmd_waiver_99')
                const challengeId = WebAuthnChallengeId.make('chl_cloned_99')
                const credentialId = WebAuthnCredentialId.make('cred_yubikey_5')

                yield* store.setRepoPermission({
                  organizationId: orgId,
                  repositoryNodeId: repoId,
                  userId,
                  permission: 'write',
                  verifiedAtMs: nowMs,
                })
                yield* store.putCommand({
                  commandId: startCmdId,
                  decisionId: DecisionId.make('dec_start'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'start_verification_attempt',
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
                yield* store.putCommand({
                  commandId: waiverCmdId,
                  decisionId: DecisionId.make('dec_waiver'),
                  organizationId: orgId,
                  changeRequestKey: crKey,
                  actionKind: 'waiver',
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
                yield* store.putWebAuthnCredential({
                  credentialId,
                  organizationId: orgId,
                  userId,
                  rpId: 'inbox.patchplane.dev',
                  signCount: 5,
                })
                yield* store.putWebAuthnChallenge({
                  challenge: {
                    challengeId,
                    organizationId: orgId,
                    changeRequestKey: crKey,
                    commandId: waiverCmdId,
                    actorUserId: userId,
                    rpId: 'inbox.patchplane.dev',
                    expectedDigest: DIGEST_B,
                    expiresAtMs: nowMs + 60_000,
                  },
                  proof: {
                    challengeId,
                    credentialId,
                    rpId: 'inbox.patchplane.dev',
                    userVerified: true,
                    signCount: 5,
                    presentedDigest: DIGEST_B,
                  },
                })

                return {
                  store,
                  orgId,
                  crKey,
                  startCmdId,
                  waiverCmdId,
                  challengeId,
                }
              }),
            )

            const outcome = yield* when(
              'attempt 1 starts, concurrent attempt 2 is attempted, attempt 1 finishes, attempt 3 starts, and a cloned hardware key attempts WebAuthn confirmation',
              Effect.gen(function* () {
                const makeCrClient = yield* ChangeRequestEntity.client
                const client = makeCrClient(setup.crKey)

                const first = yield* client.StartVerificationAttempt({
                  commandId: setup.startCmdId,
                  organizationId: setup.orgId,
                  attemptId: AttemptId.make('att_1'),
                  headSha: HEAD_SHA_1,
                  tarballSha256: DIGEST_A,
                })

                const concurrentExit = yield* Effect.exit(
                  client.StartVerificationAttempt({
                    commandId: setup.startCmdId,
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

                const nextAttempt = yield* client.StartVerificationAttempt({
                  commandId: setup.startCmdId,
                  organizationId: setup.orgId,
                  attemptId: AttemptId.make('att_3'),
                  headSha: HEAD_SHA_2,
                  tarballSha256: DIGEST_B,
                })

                const clonedKeyExit = yield* Effect.exit(
                  client.ConfirmHumanAttestedDecision({
                    commandId: setup.waiverCmdId,
                    organizationId: setup.orgId,
                    webauthnChallengeId: setup.challengeId,
                  }),
                )

                return { first, concurrentExit, nextAttempt, clonedKeyExit }
              }),
            )

            yield* then(
              'generation fencing enforces one active attempt at a time and hardware signCount rollback is denied',
              Effect.sync(() => {
                expect(outcome.first.generation).toBe(1)
                expect(Exit.isFailure(outcome.concurrentExit)).toBe(true)
                expect(outcome.nextAttempt.generation).toBe(2)
                expect(Exit.isFailure(outcome.clonedKeyExit)).toBe(true)
              }),
            )
          }),
        ),
    )
  })
})
