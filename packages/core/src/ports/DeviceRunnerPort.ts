import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import type {
  DeviceVerificationSecurityError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import type {
  DeviceDispatchId,
  OrganizationId,
  RedemptionNonceId,
} from '@patchplane/domain/ids'
import type {
  ArtifactRedemptionNonceRecord,
  ArtifactRedemptionPurpose,
  DeviceVerificationDispatchRecord,
} from '@patchplane/domain/metering'

export interface DeviceExternalDispatchInput {
  readonly dispatchRecord: DeviceVerificationDispatchRecord
  readonly downloadApkNonceId: RedemptionNonceId
  readonly downloadDriverNonceId: RedemptionNonceId
  readonly uploadDiagnosticsNonceId: RedemptionNonceId
}

export type ConsumeRedemptionNonceOutcome =
  | {
      readonly status: 'consumed'
      readonly record: ArtifactRedemptionNonceRecord
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'expired' }
  | { readonly status: 'already_consumed' }
  | { readonly status: 'purpose_mismatch' }
  | { readonly status: 'payload_too_large' }

/**
 * Dispatches isolated cloud Device Verification (KVM / emulator) runs
 * (ADR 0012 §5). Receives ONLY opaque one-time Worker-mediated redemption
 * nonces — never raw R2/S3 presigned URLs or bucket credentials.
 */
export interface DeviceRunnerPortShape {
  readonly dispatchWorkflow: (
    input: DeviceExternalDispatchInput,
  ) => Effect.Effect<
    { readonly workflowRunId: number },
    DeviceVerificationSecurityError
  >
}

export class DeviceRunnerPort extends Context.Service<
  DeviceRunnerPort,
  DeviceRunnerPortShape
>()('@patchplane/core/ports/DeviceRunnerPort') {}

/**
 * Persistence boundary for Device Verification dispatch provenance records and
 * single-use Worker-mediated R2 artifact redemption nonces.
 */
export interface DeviceVerificationStateStoreShape {
  readonly saveDispatchRecord: (
    record: DeviceVerificationDispatchRecord,
  ) => Effect.Effect<void, StoragePersistenceError>

  /**
   * Binds `workflowRunId` once (`WHERE workflow_run_id IS NULL`). Returns
   * `false` if already bound to a different run.
   */
  readonly bindWorkflowRunIdOnce: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: DeviceDispatchId
    readonly workflowRunId: number
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly getDispatchRecord: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: DeviceDispatchId
  }) => Effect.Effect<
    Option.Option<DeviceVerificationDispatchRecord>,
    StoragePersistenceError
  >

  /**
   * Atomically marks a verified dispatch callback finalized once
   * (`WHERE callback_finalized_at_ms IS NULL`), preventing duplicate or
   * conflicting callback replays.
   */
  readonly finalizeDispatchCallbackOnce: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: DeviceDispatchId
    readonly finalizedAtMs: number
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly saveRedemptionNonce: (
    record: ArtifactRedemptionNonceRecord,
  ) => Effect.Effect<void, StoragePersistenceError>

  /** Revokes all unconsumed nonces for a failed dispatch immediately. */
  readonly revokeNoncesForDispatch: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: DeviceDispatchId
    readonly revokedAtMs: number
  }) => Effect.Effect<number, StoragePersistenceError>

  /**
   * Atomically validates purpose, payload size cap, expiry, and single-use
   * state BEFORE burning the nonce so wrong-purpose or oversized requests
   * never destroy a legitimate unused nonce.
   */
  readonly consumeRedemptionNonceAtomic: (input: {
    readonly organizationId: OrganizationId
    readonly nonceId: RedemptionNonceId
    readonly expectedPurpose: ArtifactRedemptionPurpose
    readonly payloadBytesLength?: number
    readonly nowMs: number
  }) => Effect.Effect<ConsumeRedemptionNonceOutcome, StoragePersistenceError>
}

export class DeviceVerificationStateStore extends Context.Service<
  DeviceVerificationStateStore,
  DeviceVerificationStateStoreShape
>()('@patchplane/core/ports/DeviceRunnerPort/DeviceVerificationStateStore') {}
