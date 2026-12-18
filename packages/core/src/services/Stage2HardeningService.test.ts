import { describe, expect, layer } from '@effect/vitest'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Str from 'effect/String'
import { sha256BytesHex, sha256Hex } from '@patchplane/domain/authority'
import {
  AttemptId,
  ChangeRequestKey,
  CommitSha,
  OrganizationId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  Stage2RunnerPort,
  Stage2StateStore,
} from '../ports/Stage2RunnerPort.ts'
import { makeInMemoryStage2StateStore } from '../testing/InMemoryPhase2BStores.ts'
import {
  Stage2HardeningService,
  Stage2HardeningServiceLive,
} from './Stage2HardeningService.ts'

const ORG_ID = OrganizationId.make('org_stage2')
const CR_KEY = ChangeRequestKey.make('org_stage2:77:R_arbeo:33')
const ATTEMPT_ID = AttemptId.make('att_s2_1')
const DEFAULT_SHA = CommitSha.make(Str.repeat(40)('a'))
const OTHER_SHA = CommitSha.make(Str.repeat(40)('b'))
const SAFE_MAESTRO_DRIVER =
  'appId: com.arbeo.dev\n---\n- launchApp\n- assertVisible: "+05:00"\n'

describe('Stage2HardeningService Scenarios (ADR 0012 §5 / S-12 / N-3)', () => {
  layer(SecureRandom.layerWebCrypto)((it) => {
    it.effect(
      'Given a hardened Stage-2 dispatch with trusted APK bytes and safe Maestro driver, When wrong-purpose redemption, valid single-use redemption, replay, oversized upload, forged callback, valid callback, and callback replay execute, Then mismatches do not burn unused nonces, replays fail with already_consumed, and callbacks finalize strictly once',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const apkBytes = new TextEncoder().encode('fake-apk-binary-v1')

            const services = yield* given(
              'a Stage2HardeningService backed by an in-memory store and mock runner returning workflowRunId 8842',
              Effect.gen(function* () {
                const storeHandle = yield* makeInMemoryStage2StateStore
                return yield* Layer.build(
                  Stage2HardeningServiceLive.pipe(
                    Layer.provide(
                      Layer.succeed(Stage2StateStore, storeHandle.store),
                    ),
                    Layer.provide(
                      Layer.succeed(Stage2RunnerPort, {
                        dispatchWorkflow: () =>
                          Effect.succeed({ workflowRunId: 8842 }),
                      }),
                    ),
                    Layer.provide(SecureRandom.layerWebCrypto),
                  ),
                )
              }),
            )

            const results = yield* when(
              'mismatched redemption precedes valid redemption, replay is tried, oversized upload is rejected, and callbacks are verified twice',
              Effect.gen(function* () {
                const service = yield* Stage2HardeningService
                const dispatched = yield* service.dispatchHardenedRun({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_ID,
                  workflowId: 'stage2-android-kvm.yml',
                  dispatchedDefaultBranchSha: DEFAULT_SHA,
                  workflowDefinitionCheck: {
                    dispatchesDefaultBranchOnly: true,
                    checksOutPrHead: false,
                    permissionsEmpty: true,
                    usesActionsCache: false,
                    targetRepoVisibility: 'private',
                    runnerRepoIsDedicatedPrivate: false,
                  },
                  trustedApkBytes: apkBytes,
                  testDriverSource: SAFE_MAESTRO_DRIVER,
                })

                // Wrong-purpose redemption must NOT burn the legitimate unused nonce.
                const wrongPurposeErr = yield* service
                  .redeemOneTimeNonce({
                    organizationId: ORG_ID,
                    nonceId: dispatched.downloadApkNonceId,
                    expectedPurpose: 'download_driver',
                  })
                  .pipe(Effect.flip)

                const firstRedeem = yield* service.redeemOneTimeNonce({
                  organizationId: ORG_ID,
                  nonceId: dispatched.downloadApkNonceId,
                  expectedPurpose: 'download_apk',
                })

                const replayErr = yield* service
                  .redeemOneTimeNonce({
                    organizationId: ORG_ID,
                    nonceId: dispatched.downloadApkNonceId,
                    expectedPurpose: 'download_apk',
                  })
                  .pipe(Effect.flip)

                const missingUploadSizeErr = yield* service
                  .redeemOneTimeNonce({
                    organizationId: ORG_ID,
                    nonceId: dispatched.uploadDiagnosticsNonceId,
                    expectedPurpose: 'upload_diagnostics',
                  })
                  .pipe(Effect.flip)

                const oversizedUploadErr = yield* service
                  .redeemOneTimeNonce({
                    organizationId: ORG_ID,
                    nonceId: dispatched.uploadDiagnosticsNonceId,
                    expectedPurpose: 'upload_diagnostics',
                    payloadBytesLength: 200 * 1024 * 1024,
                  })
                  .pipe(Effect.flip)

                const forgedShaErr = yield* service
                  .verifyAuthenticatedCallback({
                    organizationId: ORG_ID,
                    callback: {
                      dispatchId: dispatched.dispatchRecord.dispatchId,
                      workflowRunId: 8842,
                      workflowId: 'stage2-android-kvm.yml',
                      headSha: OTHER_SHA,
                      attemptNonce: dispatched.dispatchRecord.attemptNonce,
                      observedApkSha256: dispatched.dispatchRecord.apkSha256,
                      observedDriverSha256:
                        dispatched.dispatchRecord.driverSha256,
                      passed: true,
                      summaryCode: 'ok',
                    },
                  })
                  .pipe(Effect.flip)

                const forgedDigestErr = yield* service
                  .verifyAuthenticatedCallback({
                    organizationId: ORG_ID,
                    callback: {
                      dispatchId: dispatched.dispatchRecord.dispatchId,
                      workflowRunId: 8842,
                      workflowId: 'stage2-android-kvm.yml',
                      headSha: DEFAULT_SHA,
                      attemptNonce: dispatched.dispatchRecord.attemptNonce,
                      observedApkSha256: sha256Hex('tampered-apk'),
                      observedDriverSha256:
                        dispatched.dispatchRecord.driverSha256,
                      passed: true,
                      summaryCode: 'ok',
                    },
                  })
                  .pipe(Effect.flip)

                const validCallbackPayload = {
                  dispatchId: dispatched.dispatchRecord.dispatchId,
                  workflowRunId: 8842,
                  workflowId: 'stage2-android-kvm.yml',
                  headSha: DEFAULT_SHA,
                  attemptNonce: dispatched.dispatchRecord.attemptNonce,
                  observedApkSha256: dispatched.dispatchRecord.apkSha256,
                  observedDriverSha256: dispatched.dispatchRecord.driverSha256,
                  passed: true,
                  summaryCode: 'arbeo_timezone_pass',
                }

                const validCallback =
                  yield* service.verifyAuthenticatedCallback({
                    organizationId: ORG_ID,
                    callback: validCallbackPayload,
                  })

                const callbackReplayErr = yield* service
                  .verifyAuthenticatedCallback({
                    organizationId: ORG_ID,
                    callback: { ...validCallbackPayload, passed: false },
                  })
                  .pipe(Effect.flip)

                return {
                  dispatched,
                  wrongPurposeErr,
                  firstRedeem,
                  replayErr,
                  missingUploadSizeErr,
                  oversizedUploadErr,
                  forgedShaErr,
                  forgedDigestErr,
                  validCallback,
                  callbackReplayErr,
                }
              }).pipe(Effect.provide(services)),
            )

            yield* then(
              'authoritative SHA-256 matches trusted bytes, CSPRNG nonces are 64-hex-char, mismatch preserves nonce, replay fails with already_consumed, upload size is mandatory, and callback replay fails closed',
              Effect.sync(() => {
                expect(results.dispatched.dispatchRecord.apkSha256).toBe(
                  sha256BytesHex(apkBytes),
                )
                expect(
                  results.dispatched.dispatchRecord.attemptNonce.length,
                ).toBe(64)
                expect(results.wrongPurposeErr._tag).toBe('Stage2SecurityError')
                expect(results.firstRedeem.consumedAtMs).toBeDefined()
                expect(results.replayErr._tag).toBe('Stage2SecurityError')
                if (results.replayErr._tag === 'Stage2SecurityError') {
                  expect(results.replayErr.reason).toBe(
                    'redemption_nonce_already_consumed',
                  )
                }
                expect(results.missingUploadSizeErr._tag).toBe(
                  'Stage2SecurityError',
                )
                expect(results.oversizedUploadErr._tag).toBe(
                  'Stage2SecurityError',
                )
                if (results.oversizedUploadErr._tag === 'Stage2SecurityError') {
                  expect(results.oversizedUploadErr.reason).toBe(
                    'redemption_payload_too_large',
                  )
                }
                expect(results.forgedShaErr._tag).toBe('Stage2SecurityError')
                expect(results.forgedDigestErr._tag).toBe('Stage2SecurityError')
                expect(results.validCallback.verified).toBe(true)
                expect(results.validCallback.passed).toBe(true)
                expect(results.callbackReplayErr._tag).toBe(
                  'Stage2SecurityError',
                )
                if (results.callbackReplayErr._tag === 'Stage2SecurityError') {
                  expect(results.callbackReplayErr.reason).toBe(
                    'callback_provenance_mismatch',
                  )
                  expect(results.callbackReplayErr.detail).toBe(
                    'callback_already_finalized',
                  )
                }
              }),
            )
          }),
        ),
    )
  })
})
