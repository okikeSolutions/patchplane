import { describe, expect, layer } from '@effect/vitest'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Inspectable from 'effect/Inspectable'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Redacted from 'effect/Redacted'
import * as Ref from 'effect/Ref'
import { sha256Hex } from '@patchplane/domain/authority'
import { DEFAULT_BUDGET_POLICY } from '@patchplane/domain/budget'
import {
  AttemptId,
  ChangeRequestKey,
  InstallationId,
  OrganizationId,
  UserId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  MeteringStateStore,
  MeteringUpstreamPort,
  type MeteringUpstreamPortShape,
  type UpstreamModelCallResult,
} from '../ports/MeteringGatewayPort.ts'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import { makeInMemoryMeteringStateStore } from '../testing/InMemoryExecutionStores.ts'
import { makeInMemoryVerifierLedgerStore } from '../testing/InMemoryVerifierLedgerStore.ts'
import { initializeChangeRequestBudget } from './BudgetLedgerService.ts'
import {
  MeteringGatewayService,
  MeteringGatewayServiceLive,
} from './MeteringGatewayService.ts'

const ORG_ID = OrganizationId.make('org_metering')
const INSTALL_ID = InstallationId.make('99')
const CR_KEY = ChangeRequestKey.make('org_metering:99:R_meter:12')
const ATTEMPT_ID = AttemptId.make('att_meter_1')
const ACTOR_USER_ID = UserId.make('usr_maintainer_1')

describe('MeteringGatewayService Scenarios (ADR 0012 §3.2, §3.5)', () => {
  layer(SecureRandom.layerWebCrypto)((it) => {
    it.effect(
      'Given an attempt-scoped CSPRNG virtual key and CR budget, When completed, unconfirmed-cancelled, and fiber-interrupted LLM calls run and then the key is revoked, Then confirmed calls settle actual cost, unconfirmed and interrupted calls settle worst-case reserve without leaking budget, and revoked keys fail closed',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'an initialized CR budget and metering gateway whose 3rd upstream call blocks until interrupted',
              Effect.gen(function* () {
                const verifierHandle = yield* makeInMemoryVerifierLedgerStore
                const meteringStoreHandle =
                  yield* makeInMemoryMeteringStateStore
                const callIdxRef = yield* Ref.make(0)
                const thirdCallStarted = yield* Deferred.make<void>()

                const upstream: MeteringUpstreamPortShape = {
                  invokeModelWithVirtualKey: () =>
                    Ref.modify(callIdxRef, (n) => [n, n + 1] as const).pipe(
                      Effect.flatMap(
                        (idx): Effect.Effect<UpstreamModelCallResult> =>
                          Match.value(idx).pipe(
                            Match.when(0, () =>
                              Effect.succeed({
                                outcome: 'completed' as const,
                                confirmedActualMicroCents: 120_000,
                                outputSummaryDigest: sha256Hex('call-0'),
                              }),
                            ),
                            Match.when(1, () =>
                              Effect.succeed({
                                outcome: 'cancelled_unconfirmed' as const,
                                outputSummaryDigest: sha256Hex('call-1-cancel'),
                              }),
                            ),
                            Match.orElse(() =>
                              Deferred.succeed(
                                thirdCallStarted,
                                undefined,
                              ).pipe(Effect.andThen(Effect.never)),
                            ),
                          ),
                      ),
                    ),
                }

                yield* initializeChangeRequestBudget({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY,
                  prTrustOrigin: 'same_repo_member',
                  policy: DEFAULT_BUDGET_POLICY,
                }).pipe(
                  Effect.provideService(
                    VerifierLedgerStore,
                    verifierHandle.store,
                  ),
                )

                const services = yield* Layer.build(
                  MeteringGatewayServiceLive.pipe(
                    Layer.provide(
                      Layer.succeed(
                        MeteringStateStore,
                        meteringStoreHandle.store,
                      ),
                    ),
                    Layer.provide(
                      Layer.succeed(MeteringUpstreamPort, upstream),
                    ),
                    Layer.provide(
                      Layer.succeed(VerifierLedgerStore, verifierHandle.store),
                    ),
                    Layer.provide(SecureRandom.layerWebCrypto),
                  ),
                )

                return { verifierHandle, thirdCallStarted, services }
              }),
            )

            const outcome = yield* when(
              'a virtual key is issued, completed + unconfirmed-cancel + interrupted calls execute, the key is revoked, and another call is attempted',
              Effect.gen(function* () {
                const service = yield* MeteringGatewayService
                const issued = yield* service.issueAttemptVirtualKey({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_ID,
                })

                const firstCall = yield* service.executeMeteredModelCall({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_ID,
                  virtualKeyId: issued.record.virtualKeyId,
                  presentedSecret: issued.secret,
                  kind: 'llm_derivation',
                  model: 'verifier-model',
                  promptDigest: sha256Hex('p1'),
                  worstCaseMicroCents: 500_000,
                })

                const cancelledCall = yield* service.executeMeteredModelCall({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_ID,
                  virtualKeyId: issued.record.virtualKeyId,
                  presentedSecret: issued.secret,
                  kind: 'llm_adaptation',
                  model: 'verifier-model',
                  promptDigest: sha256Hex('p2'),
                  worstCaseMicroCents: 400_000,
                })

                // Start 3rd call and interrupt it mid-flight (Stop semantics)
                const interruptedFiber = yield* Effect.forkChild(
                  service.executeMeteredModelCall({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: ATTEMPT_ID,
                    virtualKeyId: issued.record.virtualKeyId,
                    presentedSecret: issued.secret,
                    model: 'verifier-model',
                    promptDigest: sha256Hex('p3-interrupt'),
                    worstCaseMicroCents: 300_000,
                  }),
                )
                yield* Deferred.await(setup.thirdCallStarted)
                yield* Fiber.interrupt(interruptedFiber)

                const revokedCount = yield* service.revokeAttemptVirtualKeys({
                  organizationId: ORG_ID,
                  attemptId: ATTEMPT_ID,
                })

                const afterRevokeErr = yield* service
                  .executeMeteredModelCall({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: ATTEMPT_ID,
                    virtualKeyId: issued.record.virtualKeyId,
                    presentedSecret: issued.secret,
                    model: 'verifier-model',
                    promptDigest: sha256Hex('p4'),
                    worstCaseMicroCents: 100_000,
                  })
                  .pipe(Effect.flip)

                const finalBudget =
                  yield* setup.verifierHandle.store.getChangeRequestBudget({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                  })

                return {
                  issued,
                  firstCall,
                  cancelledCall,
                  revokedCount,
                  afterRevokeErr,
                  finalBudget,
                }
              }).pipe(Effect.provide(setup.services)),
            )

            yield* then(
              'completed settles 120k, unconfirmed settles 400k, interrupted stream settles 300k worst-case (820k total spent, 0 reserved), secret stays Redacted, and revoked key fails closed',
              Effect.sync(() => {
                expect(Redacted.isRedacted(outcome.issued.secret)).toBe(true)
                expect(Inspectable.toStringUnknown(outcome.issued.secret)).toBe(
                  '"<redacted>"',
                )
                expect(Redacted.value(outcome.issued.secret).length).toBe(70)
                expect(outcome.firstCall.settledMicroCents).toBe(120_000)
                expect(outcome.cancelledCall.settledMicroCents).toBe(400_000)
                expect(outcome.revokedCount).toBe(1)
                expect(outcome.afterRevokeErr._tag).toBe('MeteringGatewayError')
                if (outcome.afterRevokeErr._tag === 'MeteringGatewayError') {
                  expect(outcome.afterRevokeErr.reason).toBe(
                    'virtual_key_revoked',
                  )
                }
                expect(outcome.finalBudget._tag).toBe('Some')
                if (outcome.finalBudget._tag === 'Some') {
                  expect(outcome.finalBudget.value.spentMicroCents).toBe(
                    820_000,
                  )
                  expect(outcome.finalBudget.value.reservedMicroCents).toBe(0)
                }
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given an attempt exceeding the CR budget cap, When executeMeteredModelCall is denied, Then the attempt virtual key is immediately revoked per ADR 0012 §3.2',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'a CR budget initialized with cap 5_000_000 micro-cents',
              Effect.gen(function* () {
                const verifierHandle = yield* makeInMemoryVerifierLedgerStore
                const meteringStoreHandle =
                  yield* makeInMemoryMeteringStateStore
                yield* initializeChangeRequestBudget({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY,
                  prTrustOrigin: 'same_repo_member',
                  policy: DEFAULT_BUDGET_POLICY,
                }).pipe(
                  Effect.provideService(
                    VerifierLedgerStore,
                    verifierHandle.store,
                  ),
                )
                const services = yield* Layer.build(
                  MeteringGatewayServiceLive.pipe(
                    Layer.provide(
                      Layer.succeed(
                        MeteringStateStore,
                        meteringStoreHandle.store,
                      ),
                    ),
                    Layer.provide(
                      Layer.succeed(MeteringUpstreamPort, {
                        invokeModelWithVirtualKey: () =>
                          Effect.succeed({
                            outcome: 'completed' as const,
                            confirmedActualMicroCents: 1,
                            outputSummaryDigest: sha256Hex('ok'),
                          }),
                      }),
                    ),
                    Layer.provide(
                      Layer.succeed(VerifierLedgerStore, verifierHandle.store),
                    ),
                    Layer.provide(SecureRandom.layerWebCrypto),
                  ),
                )
                return { services }
              }),
            )

            const outcome = yield* when(
              'a call exceeding cap fails with BudgetDeniedError and a smaller follow-up call uses the same key',
              Effect.gen(function* () {
                const service = yield* MeteringGatewayService
                const issued = yield* service.issueAttemptVirtualKey({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_ID,
                })
                const budgetErr = yield* service
                  .executeMeteredModelCall({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: ATTEMPT_ID,
                    virtualKeyId: issued.record.virtualKeyId,
                    presentedSecret: issued.secret,
                    model: 'verifier-model',
                    promptDigest: sha256Hex('overcap'),
                    worstCaseMicroCents: 9_000_000,
                  })
                  .pipe(Effect.flip)
                const followUpErr = yield* service
                  .executeMeteredModelCall({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: ATTEMPT_ID,
                    virtualKeyId: issued.record.virtualKeyId,
                    presentedSecret: issued.secret,
                    model: 'verifier-model',
                    promptDigest: sha256Hex('small'),
                    worstCaseMicroCents: 100,
                  })
                  .pipe(Effect.flip)
                return { budgetErr, followUpErr }
              }).pipe(Effect.provide(setup.services)),
            )

            yield* then(
              'first call fails with BudgetDeniedError and follow-up fails with virtual_key_revoked',
              Effect.sync(() => {
                expect(outcome.budgetErr._tag).toBe('BudgetDeniedError')
                expect(outcome.followUpErr._tag).toBe('MeteringGatewayError')
                if (outcome.followUpErr._tag === 'MeteringGatewayError') {
                  expect(outcome.followUpErr.reason).toBe('virtual_key_revoked')
                }
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given MCP Stop requests from a conflicted implementing session (including whitespace padding) and repeated requests from an authorized session, When authorizeMcpStop runs, Then conflicted sessions are rejected and requests beyond the sliding window cap are rate-limited',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const services = yield* given(
              'a live MeteringGatewayService with default Stop rate limit (3 per window)',
              Effect.gen(function* () {
                const verifierHandle = yield* makeInMemoryVerifierLedgerStore
                const meteringStoreHandle =
                  yield* makeInMemoryMeteringStateStore
                const noopUpstream: MeteringUpstreamPortShape = {
                  invokeModelWithVirtualKey: () =>
                    Effect.succeed({
                      outcome: 'completed' as const,
                      confirmedActualMicroCents: 1,
                      outputSummaryDigest: sha256Hex('noop'),
                    }),
                }
                return yield* Layer.build(
                  MeteringGatewayServiceLive.pipe(
                    Layer.provide(
                      Layer.succeed(
                        MeteringStateStore,
                        meteringStoreHandle.store,
                      ),
                    ),
                    Layer.provide(
                      Layer.succeed(MeteringUpstreamPort, noopUpstream),
                    ),
                    Layer.provide(
                      Layer.succeed(VerifierLedgerStore, verifierHandle.store),
                    ),
                    Layer.provide(SecureRandom.layerWebCrypto),
                  ),
                )
              }),
            )

            const results = yield* when(
              'the implementing session (padded with whitespace) calls Stop, then an authorized session calls Stop 4 times',
              Effect.gen(function* () {
                const service = yield* MeteringGatewayService
                const conflictedErr = yield* service
                  .authorizeMcpStop({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    actorUserId: ACTOR_USER_ID,
                    callerSessionId: ' sess_impl ',
                    implementingSessionId: 'sess_impl',
                  })
                  .pipe(Effect.flip)

                const ok1 = yield* service.authorizeMcpStop({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  actorUserId: ACTOR_USER_ID,
                  callerSessionId: 'sess_reviewer',
                  implementingSessionId: 'sess_impl',
                })
                const ok2 = yield* service.authorizeMcpStop({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  actorUserId: ACTOR_USER_ID,
                  callerSessionId: 'sess_reviewer',
                  implementingSessionId: 'sess_impl',
                })
                const ok3 = yield* service.authorizeMcpStop({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  actorUserId: ACTOR_USER_ID,
                  callerSessionId: 'sess_reviewer',
                  implementingSessionId: 'sess_impl',
                })
                const rateLimitedErr = yield* service
                  .authorizeMcpStop({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    actorUserId: ACTOR_USER_ID,
                    callerSessionId: 'sess_reviewer',
                    implementingSessionId: 'sess_impl',
                  })
                  .pipe(Effect.flip)

                return { conflictedErr, ok1, ok2, ok3, rateLimitedErr }
              }).pipe(Effect.provide(services)),
            )

            yield* then(
              'padded conflicted session is rejected, first 3 authorized stops succeed, and the 4th is rate-limited',
              Effect.sync(() => {
                expect(results.conflictedErr._tag).toBe('MeteringGatewayError')
                if (results.conflictedErr._tag === 'MeteringGatewayError') {
                  expect(results.conflictedErr.reason).toBe(
                    'stop_conflicted_session_forbidden',
                  )
                }
                expect(results.ok1.requestsInWindow).toBe(1)
                expect(results.ok2.requestsInWindow).toBe(2)
                expect(results.ok3.requestsInWindow).toBe(3)
                expect(results.rateLimitedErr._tag).toBe('MeteringGatewayError')
                if (results.rateLimitedErr._tag === 'MeteringGatewayError') {
                  expect(results.rateLimitedErr.reason).toBe(
                    'stop_rate_limited',
                  )
                }
              }),
            )
          }),
        ),
    )
  })
})
