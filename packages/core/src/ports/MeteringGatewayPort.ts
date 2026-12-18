import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import type * as Redacted from 'effect/Redacted'
import type {
  MeteringGatewayError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import type {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  VirtualKeyId,
} from '@patchplane/domain/ids'
import type {
  MeteringModelCallOutcome,
  MeteringVirtualKeyRecord,
} from '@patchplane/domain/metering'

export interface UpstreamModelCallInput {
  readonly virtualKey: Redacted.Redacted
  readonly model: string
  readonly promptDigest: string
  readonly maxCostMicroCents: number
}

export interface UpstreamModelCallResult {
  readonly outcome: MeteringModelCallOutcome
  readonly confirmedActualMicroCents?: number
  readonly outputSummaryDigest: string
}

/**
 * Trusted model metering upstream adapter (ADR 0012 §3.2).
 * Implemented by a thin metering gateway client in `packages/plugins`;
 * never passes long-lived credentials into hostile sandboxes.
 */
export interface MeteringUpstreamPortShape {
  readonly invokeModelWithVirtualKey: (
    input: UpstreamModelCallInput,
  ) => Effect.Effect<UpstreamModelCallResult, MeteringGatewayError>
}

export class MeteringUpstreamPort extends Context.Service<
  MeteringUpstreamPort,
  MeteringUpstreamPortShape
>()('@patchplane/core/ports/MeteringGatewayPort/MeteringUpstreamPort') {}

/**
 * Persistence boundary for short-lived attempt virtual keys and MCP Stop
 * rate-limit windows (ADR 0012 §3.2, §3.5).
 */
export interface MeteringStateStoreShape {
  readonly saveVirtualKey: (input: {
    readonly record: MeteringVirtualKeyRecord
    readonly secretHash: string
  }) => Effect.Effect<void, StoragePersistenceError>

  readonly getVirtualKey: (input: {
    readonly organizationId: OrganizationId
    readonly virtualKeyId: VirtualKeyId
  }) => Effect.Effect<
    Option.Option<{
      readonly record: MeteringVirtualKeyRecord
      readonly secretHash: string
    }>,
    StoragePersistenceError
  >

  readonly revokeVirtualKeysForAttempt: (input: {
    readonly organizationId: OrganizationId
    readonly attemptId: AttemptId
    readonly revokedAtMs: number
  }) => Effect.Effect<number, StoragePersistenceError>

  /**
   * Atomically checks the sliding window `[nowMs - windowMs, nowMs]` and
   * records the MCP Stop attempt ONLY if the count is below `maxRequests`.
   * Prevents rejected spam from permanently saturating the sliding window.
   */
  readonly tryConsumeMcpStopQuota: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly nowMs: number
    readonly windowMs: number
    readonly maxRequests: number
  }) => Effect.Effect<
    { readonly allowed: boolean; readonly requestsInWindow: number },
    StoragePersistenceError
  >
}

export class MeteringStateStore extends Context.Service<
  MeteringStateStore,
  MeteringStateStoreShape
>()('@patchplane/core/ports/MeteringGatewayPort/MeteringStateStore') {}
