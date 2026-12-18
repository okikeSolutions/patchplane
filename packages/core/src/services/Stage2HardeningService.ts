import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import {
  bytesToHex,
  constantTimeEqual,
  sha256BytesHex,
} from '@patchplane/domain/authority'
import {
  Stage2SecurityError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  type AttemptId,
  type ChangeRequestKey,
  type CommitSha,
  type OrganizationId,
  RedemptionNonceId,
  type Sha256Hex,
  Stage2DispatchId,
} from '@patchplane/domain/ids'
import {
  type Stage2CallbackPayload,
  type Stage2DispatchRecord,
  type Stage2RedemptionNonceRecord,
  type Stage2RedemptionPurpose,
  type Stage2WorkflowDefinitionCheck,
  validateSafeStage2TestDriver,
  validateStage2DispatchContract,
} from '@patchplane/domain/metering'
import { withObservedSpan } from '@patchplane/observability/Observability'
import {
  Stage2RunnerPort,
  Stage2StateStore,
} from '../ports/Stage2RunnerPort.ts'

export const STAGE2_NONCE_TTL_MS = 10 * 60 * 1_000
export const STAGE2_MAX_UPLOAD_BYTES = 100 * 1024 * 1024

export interface DispatchHardenedStage2Input {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly workflowId: string
  readonly dispatchedDefaultBranchSha: CommitSha
  readonly workflowDefinitionCheck: Stage2WorkflowDefinitionCheck
  /** Raw APK bytes streamed through the trusted control plane (never trusting sandbox-reported SHA-256). */
  readonly trustedApkBytes: Uint8Array
  /** Stage-2 test driver (e.g., Maestro YAML) validated statically before dispatch. */
  readonly testDriverSource: string
  readonly maxUploadBytes?: number
}

export interface DispatchedStage2Result {
  readonly dispatchRecord: Stage2DispatchRecord
  readonly downloadApkNonceId: RedemptionNonceId
  readonly downloadDriverNonceId: RedemptionNonceId
  readonly uploadDiagnosticsNonceId: RedemptionNonceId
}

export interface Stage2HardeningServiceShape {
  readonly dispatchHardenedRun: (
    input: DispatchHardenedStage2Input,
  ) => Effect.Effect<
    DispatchedStage2Result,
    Stage2SecurityError | StoragePersistenceError
  >

  readonly redeemOneTimeNonce: (input: {
    readonly organizationId: OrganizationId
    readonly nonceId: RedemptionNonceId
    readonly expectedPurpose: Stage2RedemptionPurpose
    readonly payloadBytesLength?: number
  }) => Effect.Effect<
    Stage2RedemptionNonceRecord,
    Stage2SecurityError | StoragePersistenceError
  >

  readonly verifyAuthenticatedCallback: (input: {
    readonly organizationId: OrganizationId
    readonly callback: Stage2CallbackPayload
  }) => Effect.Effect<
    {
      readonly verified: true
      readonly dispatchId: Stage2DispatchId
      readonly passed: boolean
      readonly summaryCode: string
    },
    Stage2SecurityError | StoragePersistenceError
  >
}

export class Stage2HardeningService extends Context.Service<
  Stage2HardeningService,
  Stage2HardeningServiceShape
>()('@patchplane/core/services/Stage2HardeningService') {}

/**
 * Stage-2 cloud Android / KVM supply-chain hardening service (ADR 0012 §5 / S-12 / N-3):
 * - Enforces default-branch dispatch, zero PR-head checkout, `permissions: {}`,
 *   zero `actions/cache`, and dedicated private runner repos for public targets.
 * - Computes authoritative APK & test-driver SHA-256 strictly in the trusted plane.
 * - Statically enforces an allowlist of pure UI Maestro commands (banning
 *   `runScript`, `evalScript`, `runFlow`, `http`, GraalJS `${...}`, quoted keys).
 * - Issues 256-bit CSPRNG single-use Worker-mediated redemption nonces (revoked
 *   immediately on dispatch failure; purpose/size checked BEFORE atomic burn).
 * - Verifies GitHub-authenticated callback provenance in constant time with
 *   single-finalization replay protection.
 *
 * @stability unstable
 */
export const Stage2HardeningServiceLive = Layer.effect(
  Stage2HardeningService,
  Effect.gen(function* () {
    const runner = yield* Stage2RunnerPort
    const store = yield* Stage2StateStore
    const random = yield* SecureRandom.SecureRandom

    const issueNonce = (input: {
      readonly organizationId: OrganizationId
      readonly dispatchId: Stage2DispatchId
      readonly attemptId: AttemptId
      readonly purpose: Stage2RedemptionPurpose
      readonly expectedSha256?: Sha256Hex
      readonly maxBytes: number
      readonly nowMs: number
    }) =>
      Effect.gen(function* () {
        const entropy = yield* random.randomBytes(32)
        const nonceId = RedemptionNonceId.make(`s2n_${bytesToHex(entropy)}`)
        const optionalDigest = Match.value(input.expectedSha256).pipe(
          Match.when(Match.undefined, () => ({})),
          Match.orElse((expectedSha256) => ({ expectedSha256 })),
        )
        const record: Stage2RedemptionNonceRecord = {
          nonceId,
          organizationId: input.organizationId,
          dispatchId: input.dispatchId,
          attemptId: input.attemptId,
          purpose: input.purpose,
          ...optionalDigest,
          maxBytes: input.maxBytes,
          issuedAtMs: input.nowMs,
          expiresAtMs: input.nowMs + STAGE2_NONCE_TTL_MS,
        }
        yield* store.saveRedemptionNonce(record)
        return nonceId
      })

    const dispatchHardenedRun: Stage2HardeningServiceShape['dispatchHardenedRun'] =
      Effect.fn('Stage2HardeningService.dispatchHardenedRun')(
        function* (input) {
          const maxUploadBytes = input.maxUploadBytes ?? STAGE2_MAX_UPLOAD_BYTES
          const precheckFailure = Match.value({
            contractErr: validateStage2DispatchContract(
              input.workflowDefinitionCheck,
            ),
            driverErr: validateSafeStage2TestDriver(input.testDriverSource),
            emptyApk: input.trustedApkBytes.byteLength === 0,
            badUploadCap:
              !Number.isSafeInteger(maxUploadBytes) ||
              maxUploadBytes <= 0 ||
              maxUploadBytes > STAGE2_MAX_UPLOAD_BYTES,
          }).pipe(
            Match.when(
              ({ contractErr }) => Option.isSome(contractErr),
              ({ contractErr }) => contractErr,
            ),
            Match.when(
              ({ driverErr }) => Option.isSome(driverErr),
              ({ driverErr }) => driverErr,
            ),
            Match.when({ emptyApk: true }, () =>
              Option.some(
                Stage2SecurityError.make({
                  reason: 'callback_digest_mismatch',
                  detail: 'empty_apk_payload',
                }),
              ),
            ),
            Match.when({ badUploadCap: true }, () =>
              Option.some(
                Stage2SecurityError.make({
                  reason: 'redemption_payload_too_large',
                  detail: 'invalid_upload_cap',
                }),
              ),
            ),
            Match.orElse(() => Option.none<Stage2SecurityError>()),
          )
          if (Option.isSome(precheckFailure)) {
            return yield* precheckFailure.value
          }

          // Compute authoritative digests inside the trusted control plane.
          const apkSha256 = sha256BytesHex(input.trustedApkBytes)
          const driverBytes = new TextEncoder().encode(input.testDriverSource)
          const driverSha256 = sha256BytesHex(driverBytes)

          const nowMs = yield* Clock.currentTimeMillis
          const rawDispatchId = yield* random.uuidV7()
          const attemptNonceBytes = yield* random.randomBytes(32)
          const attemptNonce = bytesToHex(attemptNonceBytes)
          const dispatchId = Stage2DispatchId.make(`s2d_${rawDispatchId}`)

          const initialRecord: Stage2DispatchRecord = {
            dispatchId,
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            attemptId: input.attemptId,
            targetRepoVisibility:
              input.workflowDefinitionCheck.targetRepoVisibility,
            runnerRepoIsDedicatedPrivate:
              input.workflowDefinitionCheck.runnerRepoIsDedicatedPrivate,
            workflowId: input.workflowId,
            dispatchedDefaultBranchSha: input.dispatchedDefaultBranchSha,
            attemptNonce,
            apkSha256,
            driverSha256,
            dispatchedAtMs: nowMs,
          }
          yield* store.saveDispatchRecord(initialRecord)

          const downloadApkNonceId = yield* issueNonce({
            organizationId: input.organizationId,
            dispatchId,
            attemptId: input.attemptId,
            purpose: 'download_apk',
            expectedSha256: apkSha256,
            maxBytes: input.trustedApkBytes.byteLength,
            nowMs,
          })
          const downloadDriverNonceId = yield* issueNonce({
            organizationId: input.organizationId,
            dispatchId,
            attemptId: input.attemptId,
            purpose: 'download_driver',
            expectedSha256: driverSha256,
            maxBytes: driverBytes.byteLength,
            nowMs,
          })
          const uploadDiagnosticsNonceId = yield* issueNonce({
            organizationId: input.organizationId,
            dispatchId,
            attemptId: input.attemptId,
            purpose: 'upload_diagnostics',
            maxBytes: maxUploadBytes,
            nowMs,
          })

          const dispatched = yield* runner
            .dispatchWorkflow({
              dispatchRecord: initialRecord,
              downloadApkNonceId,
              downloadDriverNonceId,
              uploadDiagnosticsNonceId,
            })
            .pipe(
              withObservedSpan('Stage2HardeningService.dispatchWorkflow', {
                organizationId: input.organizationId,
                attemptId: input.attemptId,
                dispatchId,
              }),
              Effect.tapError(() =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((revokedAtMs) =>
                    store.revokeNoncesForDispatch({
                      organizationId: input.organizationId,
                      dispatchId,
                      revokedAtMs,
                    }),
                  ),
                  Effect.ignore,
                ),
              ),
            )

          const bound = yield* store.bindWorkflowRunIdOnce({
            organizationId: input.organizationId,
            dispatchId,
            workflowRunId: dispatched.workflowRunId,
          })
          if (!bound) {
            return yield* Stage2SecurityError.make({
              reason: 'callback_provenance_mismatch',
              detail: 'workflow_run_already_bound',
            })
          }

          return {
            dispatchRecord: {
              ...initialRecord,
              workflowRunId: dispatched.workflowRunId,
            },
            downloadApkNonceId,
            downloadDriverNonceId,
            uploadDiagnosticsNonceId,
          }
        },
      )

    const redeemOneTimeNonce: Stage2HardeningServiceShape['redeemOneTimeNonce'] =
      Effect.fn('Stage2HardeningService.redeemOneTimeNonce')(function* (input) {
        const badUploadSize =
          (input.expectedPurpose === 'upload_diagnostics' &&
            input.payloadBytesLength === undefined) ||
          (input.payloadBytesLength !== undefined &&
            (!Number.isSafeInteger(input.payloadBytesLength) ||
              input.payloadBytesLength < 0))
        if (badUploadSize) {
          return yield* Stage2SecurityError.make({
            reason: 'redemption_payload_too_large',
            detail: 'invalid_payload_size',
          })
        }

        const nowMs = yield* Clock.currentTimeMillis
        const optionalSize = Match.value(input.payloadBytesLength).pipe(
          Match.when(Match.undefined, () => ({})),
          Match.orElse((payloadBytesLength) => ({ payloadBytesLength })),
        )
        const outcome = yield* store.consumeRedemptionNonceAtomic({
          organizationId: input.organizationId,
          nonceId: input.nonceId,
          expectedPurpose: input.expectedPurpose,
          ...optionalSize,
          nowMs,
        })

        return yield* Match.value(outcome).pipe(
          Match.when({ status: 'consumed' }, ({ record }) =>
            Effect.succeed(record),
          ),
          Match.when({ status: 'already_consumed' }, () =>
            Effect.fail(
              Stage2SecurityError.make({
                reason: 'redemption_nonce_already_consumed',
              }),
            ),
          ),
          Match.when({ status: 'payload_too_large' }, () =>
            Effect.fail(
              Stage2SecurityError.make({
                reason: 'redemption_payload_too_large',
              }),
            ),
          ),
          Match.when({ status: 'purpose_mismatch' }, () =>
            Effect.fail(
              Stage2SecurityError.make({
                reason: 'redemption_nonce_invalid_or_expired',
                detail: 'purpose_mismatch',
              }),
            ),
          ),
          Match.whenOr({ status: 'not_found' }, { status: 'expired' }, () =>
            Effect.fail(
              Stage2SecurityError.make({
                reason: 'redemption_nonce_invalid_or_expired',
              }),
            ),
          ),
          Match.exhaustive,
        )
      })

    const verifyAuthenticatedCallback: Stage2HardeningServiceShape['verifyAuthenticatedCallback'] =
      Effect.fn('Stage2HardeningService.verifyAuthenticatedCallback')(
        function* (input) {
          const dispatch = yield* store
            .getDispatchRecord({
              organizationId: input.organizationId,
              dispatchId: input.callback.dispatchId,
            })
            .pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      Stage2SecurityError.make({
                        reason: 'callback_provenance_mismatch',
                        detail: 'dispatch_not_found',
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            )

          const cb = input.callback
          const verificationFailure = Match.value({
            alreadyFinalized: dispatch.callbackFinalizedAtMs !== undefined,
            provenanceMismatch:
              dispatch.workflowRunId === undefined ||
              dispatch.workflowRunId !== cb.workflowRunId ||
              dispatch.workflowId !== cb.workflowId ||
              dispatch.dispatchedDefaultBranchSha !== cb.headSha ||
              !constantTimeEqual({
                left: dispatch.attemptNonce,
                right: cb.attemptNonce,
              }),
            digestMismatch:
              !constantTimeEqual({
                left: dispatch.apkSha256,
                right: cb.observedApkSha256,
              }) ||
              !constantTimeEqual({
                left: dispatch.driverSha256,
                right: cb.observedDriverSha256,
              }),
          }).pipe(
            Match.when({ alreadyFinalized: true }, () =>
              Stage2SecurityError.make({
                reason: 'callback_provenance_mismatch',
                detail: 'callback_already_finalized',
              }),
            ),
            Match.when({ provenanceMismatch: true }, () =>
              Stage2SecurityError.make({
                reason: 'callback_provenance_mismatch',
              }),
            ),
            Match.when({ digestMismatch: true }, () =>
              Stage2SecurityError.make({
                reason: 'callback_digest_mismatch',
              }),
            ),
            Match.orElse(() => undefined),
          )
          if (verificationFailure !== undefined) {
            return yield* verificationFailure
          }

          const nowMs = yield* Clock.currentTimeMillis
          const finalized = yield* store.finalizeDispatchCallbackOnce({
            organizationId: input.organizationId,
            dispatchId: dispatch.dispatchId,
            finalizedAtMs: nowMs,
          })
          if (!finalized) {
            return yield* Stage2SecurityError.make({
              reason: 'callback_provenance_mismatch',
              detail: 'callback_already_finalized',
            })
          }

          return {
            verified: true as const,
            dispatchId: dispatch.dispatchId,
            passed: cb.passed,
            summaryCode: cb.summaryCode,
          }
        },
      )

    return {
      dispatchHardenedRun,
      redeemOneTimeNonce,
      verifyAuthenticatedCallback,
    }
  }),
)
