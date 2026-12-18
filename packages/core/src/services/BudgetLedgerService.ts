import * as Clock from 'effect/Clock'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Metric from 'effect/Metric'
import * as Option from 'effect/Option'
import {
  type ActiveTimeAccumulationResult,
  type BudgetPolicy,
  type BudgetReservationKind,
  type BudgetReservationRecord,
  type ChangeRequestBudgetState,
  type PrTrustOrigin,
} from '@patchplane/domain/budget'
import {
  BudgetDeniedError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  type AttemptId,
  BudgetReservationId,
  type ChangeRequestKey,
  type InstallationId,
  type OrganizationId,
  parseChangeRequestKey,
} from '@patchplane/domain/ids'
import { AttemptActiveDurationMs } from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'

const verifyInstallationMatchesKey = (input: {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly changeRequestKey: ChangeRequestKey
}): Effect.Effect<void, BudgetDeniedError> => {
  const parsed = parseChangeRequestKey(input.changeRequestKey)
  if (
    Option.isNone(parsed) ||
    parsed.value.organizationId !== input.organizationId ||
    parsed.value.installationId !== input.installationId
  ) {
    return BudgetDeniedError.make({
      reason: 'installation_mismatch',
      changeRequestKey: input.changeRequestKey,
    })
  }
  return Effect.void
}

export const initializeChangeRequestBudget = (input: {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly changeRequestKey: ChangeRequestKey
  readonly prTrustOrigin: PrTrustOrigin
  readonly policy: BudgetPolicy
}): Effect.Effect<
  ChangeRequestBudgetState,
  BudgetDeniedError | StoragePersistenceError,
  VerifierLedgerStore
> =>
  Effect.gen(function* () {
    yield* verifyInstallationMatchesKey({
      organizationId: input.organizationId,
      installationId: input.installationId,
      changeRequestKey: input.changeRequestKey,
    })
    if (
      !Number.isSafeInteger(input.policy.changeRequestCapMicroCents) ||
      input.policy.changeRequestCapMicroCents <= 0 ||
      !Number.isSafeInteger(input.policy.organizationRollingCapMicroCents) ||
      input.policy.organizationRollingCapMicroCents <= 0 ||
      !Number.isSafeInteger(input.policy.installationRollingCapMicroCents) ||
      input.policy.installationRollingCapMicroCents <= 0 ||
      !Number.isSafeInteger(input.policy.maxActiveExecutionMs) ||
      input.policy.maxActiveExecutionMs <= 0
    ) {
      return yield* BudgetDeniedError.make({
        reason: 'invalid_budget_amount',
        changeRequestKey: input.changeRequestKey,
      })
    }
    const store = yield* VerifierLedgerStore
    const nowMs = yield* Clock.currentTimeMillis
    return yield* store.initChangeRequestBudget({
      organizationId: input.organizationId,
      installationId: input.installationId,
      changeRequestKey: input.changeRequestKey,
      prTrustOrigin: input.prTrustOrigin,
      policy: input.policy,
      nowMs,
    })
  }).pipe(
    withObservedSpan('BudgetLedger.initializeChangeRequestBudget', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
    }),
  )

export const approveForkExecutionBudget = (input: {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
}): Effect.Effect<
  ChangeRequestBudgetState,
  BudgetDeniedError | StoragePersistenceError,
  VerifierLedgerStore
> =>
  Effect.gen(function* () {
    const store = yield* VerifierLedgerStore
    const nowMs = yield* Clock.currentTimeMillis
    return yield* store.approveForkExecution({
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      nowMs,
    })
  }).pipe(
    withObservedSpan('BudgetLedger.approveForkExecutionBudget', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
    }),
  )

/**
 * Reserves worst-case spend atomically across Change Request, Organization,
 * and Installation ceilings before launching any LLM call, sandbox, or KVM run
 * (ADR 0012 §3.1–3.2). Untrusted external fork / first-time contributor PRs are
 * rejected at $0 spend until explicitly approved by a maintainer.
 *
 * @stability unstable
 */
export const reserveVerificationBudget = (input: {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly kind: BudgetReservationKind
  readonly worstCaseMicroCents: number
  readonly policy: BudgetPolicy
}): Effect.Effect<
  BudgetReservationRecord,
  BudgetDeniedError | StoragePersistenceError,
  VerifierLedgerStore | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    yield* verifyInstallationMatchesKey({
      organizationId: input.organizationId,
      installationId: input.installationId,
      changeRequestKey: input.changeRequestKey,
    })
    if (
      !Number.isSafeInteger(input.worstCaseMicroCents) ||
      input.worstCaseMicroCents <= 0
    ) {
      return yield* BudgetDeniedError.make({
        reason: 'invalid_budget_amount',
        changeRequestKey: input.changeRequestKey,
      })
    }
    const store = yield* VerifierLedgerStore
    const random = yield* SecureRandom.SecureRandom
    const rawId = yield* random.uuidV7()
    const nowMs = yield* Clock.currentTimeMillis
    return yield* store.reserveBudgetAtomic({
      reservationId: BudgetReservationId.make(`br_${rawId}`),
      organizationId: input.organizationId,
      installationId: input.installationId,
      changeRequestKey: input.changeRequestKey,
      attemptId: input.attemptId,
      kind: input.kind,
      worstCaseMicroCents: input.worstCaseMicroCents,
      policy: input.policy,
      nowMs,
    })
  }).pipe(
    withObservedSpan('BudgetLedger.reserveVerificationBudget', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      kind: input.kind,
    }),
  )

/**
 * Settles a prior budget reservation scoped to `(organizationId, changeRequestKey)`
 * (ADR 0012 §3.2):
 * - On `completed`: settles confirmed actual spend and releases unused reserve.
 * - On `cancelled`: settles at confirmed provider usage when available
 *   (`cancelled_settled_confirmed`), or charges the full worst-case reserve
 *   (`cancelled_kept_reserve`) — NEVER releasing a reserve blindly without
 *   confirmed upstream usage.
 */
export const settleVerificationBudget = (input: {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly reservationId: BudgetReservationId
  readonly mode: 'completed' | 'cancelled'
  readonly confirmedActualMicroCents?: number
}): Effect.Effect<
  BudgetReservationRecord,
  BudgetDeniedError | StoragePersistenceError,
  VerifierLedgerStore
> =>
  Effect.gen(function* () {
    if (
      input.confirmedActualMicroCents !== undefined &&
      (!Number.isSafeInteger(input.confirmedActualMicroCents) ||
        input.confirmedActualMicroCents < 0)
    ) {
      return yield* BudgetDeniedError.make({
        reason: 'invalid_budget_amount',
        changeRequestKey: input.changeRequestKey,
      })
    }
    if (
      input.mode === 'completed' &&
      input.confirmedActualMicroCents === undefined
    ) {
      return yield* BudgetDeniedError.make({
        reason: 'invalid_budget_amount',
        changeRequestKey: input.changeRequestKey,
      })
    }
    const store = yield* VerifierLedgerStore
    const nowMs = yield* Clock.currentTimeMillis
    const optionalActual = Match.value(input.confirmedActualMicroCents).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((confirmedActualMicroCents) => ({
        confirmedActualMicroCents,
      })),
    )
    return yield* store.settleBudgetAtomic({
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      reservationId: input.reservationId,
      mode: input.mode,
      ...optionalActual,
      nowMs,
    })
  }).pipe(
    withObservedSpan('BudgetLedger.settleVerificationBudget', {
      organizationId: input.organizationId,
      reservationId: input.reservationId,
      mode: input.mode,
    }),
  )

/**
 * Persists an active execution slice against the 30-minute active-time
 * accumulator (excluding approval and device-queue waits) and returns the
 * remaining execution budget (ADR 0012 §3.4). Overshooting slices clamp the
 * persisted active time to `maxActiveExecutionMs` before failing with
 * `active_time_exceeded` so elapsed work is never silently dropped.
 */
export const recordActiveExecutionSlice = (input: {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly deltaActiveMs: number
}): Effect.Effect<
  ActiveTimeAccumulationResult,
  BudgetDeniedError | StoragePersistenceError,
  VerifierLedgerStore
> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(input.deltaActiveMs) || input.deltaActiveMs < 0) {
      return yield* BudgetDeniedError.make({
        reason: 'invalid_budget_amount',
        changeRequestKey: input.changeRequestKey,
      })
    }
    const store = yield* VerifierLedgerStore
    const nowMs = yield* Clock.currentTimeMillis
    const accumulated = yield* store.accumulateActiveExecutionTime({
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      deltaActiveMs: input.deltaActiveMs,
      nowMs,
    })
    yield* Metric.update(AttemptActiveDurationMs, input.deltaActiveMs)
    return accumulated
  }).pipe(
    withObservedSpan('BudgetLedger.recordActiveExecutionSlice', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
    }),
  )
