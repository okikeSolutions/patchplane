import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import type {
  Stage2SecurityError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import type {
  OrganizationId,
  RedemptionNonceId,
  Stage2DispatchId,
} from '@patchplane/domain/ids'
import type {
  Stage2DispatchRecord,
  Stage2RedemptionNonceRecord,
  Stage2RedemptionPurpose,
} from '@patchplane/domain/metering'

export interface Stage2ExternalDispatchInput {
  readonly dispatchRecord: Stage2DispatchRecord
  readonly downloadApkNonceId: RedemptionNonceId
  readonly downloadDriverNonceId: RedemptionNonceId
  readonly uploadDiagnosticsNonceId: RedemptionNonceId
}

export type ConsumeRedemptionNonceOutcome =
  | {
      readonly status: 'consumed'
      readonly record: Stage2RedemptionNonceRecord
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'expired' }
  | { readonly status: 'already_consumed' }
  | { readonly status: 'purpose_mismatch' }
  | { readonly status: 'payload_too_large' }

/**
 * Dispatches hardened Stage-2 cloud KVM verification runs (ADR 0012 §5).
 * Receives ONLY opaque one-time Worker-mediated redemption nonces — never raw
 * R2/S3 presigned URLs or bucket credentials.
 */
export interface Stage2RunnerPortShape {
  readonly dispatchWorkflow: (
    input: Stage2ExternalDispatchInput,
  ) => Effect.Effect<{ readonly workflowRunId: number }, Stage2SecurityError>
}

export class Stage2RunnerPort extends Context.Service<
  Stage2RunnerPort,
  Stage2RunnerPortShape
>()('@patchplane/core/ports/Stage2RunnerPort') {}

/**
 * Persistence boundary for Stage-2 dispatch provenance records and single-use
 * Worker-mediated R2 redemption nonces.
 */
export interface Stage2StateStoreShape {
  readonly saveDispatchRecord: (
    record: Stage2DispatchRecord,
  ) => Effect.Effect<void, StoragePersistenceError>

  /**
   * Binds `workflowRunId` once (`WHERE workflow_run_id IS NULL`). Returns
   * `false` if already bound to a different run.
   */
  readonly bindWorkflowRunIdOnce: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: Stage2DispatchId
    readonly workflowRunId: number
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly getDispatchRecord: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: Stage2DispatchId
  }) => Effect.Effect<
    Option.Option<Stage2DispatchRecord>,
    StoragePersistenceError
  >

  /**
   * Atomically marks a verified dispatch callback finalized once
   * (`WHERE callback_finalized_at_ms IS NULL`), preventing duplicate or
   * conflicting callback replays.
   */
  readonly finalizeDispatchCallbackOnce: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: Stage2DispatchId
    readonly finalizedAtMs: number
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly saveRedemptionNonce: (
    record: Stage2RedemptionNonceRecord,
  ) => Effect.Effect<void, StoragePersistenceError>

  /** Revokes all unconsumed nonces for a failed dispatch immediately. */
  readonly revokeNoncesForDispatch: (input: {
    readonly organizationId: OrganizationId
    readonly dispatchId: Stage2DispatchId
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
    readonly expectedPurpose: Stage2RedemptionPurpose
    readonly payloadBytesLength?: number
    readonly nowMs: number
  }) => Effect.Effect<ConsumeRedemptionNonceOutcome, StoragePersistenceError>
}

export class Stage2StateStore extends Context.Service<
  Stage2StateStore,
  Stage2StateStoreShape
>()('@patchplane/core/ports/Stage2RunnerPort/Stage2StateStore') {}
