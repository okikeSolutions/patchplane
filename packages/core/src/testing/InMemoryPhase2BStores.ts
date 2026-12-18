import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import type { OrganizationId, QueueEntryId } from '@patchplane/domain/ids'
import type {
  ArtifactRedemptionNonceRecord,
  DeviceVerificationDispatchRecord,
  MeteringVirtualKeyRecord,
} from '@patchplane/domain/metering'
import type { SandboxQuarantineRecord } from '@patchplane/domain/sandbox'
import type {
  ConsumeRedemptionNonceOutcome,
  DeviceVerificationStateStoreShape,
} from '../ports/DeviceRunnerPort.ts'
import type { MeteringStateStoreShape } from '../ports/MeteringGatewayPort.ts'
import type {
  PersistedQueueLedgerEntry,
  WorkflowQueueLedgerPortShape,
} from '../ports/WorkflowQueueLedgerPort.ts'

interface QueueLedgerState {
  readonly queueEntries: ReadonlyMap<string, PersistedQueueLedgerEntry>
  readonly quarantined: ReadonlyMap<string, SandboxQuarantineRecord>
}

const orgCompositeKey = (orgId: OrganizationId, id: string): string =>
  `${orgId}:${id}`

export const makeInMemoryWorkflowQueueLedger: Effect.Effect<{
  readonly store: WorkflowQueueLedgerPortShape
  readonly getQueueEntry: (
    organizationId: OrganizationId,
    entryId: QueueEntryId,
  ) => Effect.Effect<Option.Option<PersistedQueueLedgerEntry>>
}> = Effect.gen(function* () {
  const stateRef = yield* Ref.make<QueueLedgerState>({
    queueEntries: new Map(),
    quarantined: new Map(),
  })

  const store: WorkflowQueueLedgerPortShape = {
    recordQueueOffer: (input) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.queueEntries)
        next.set(orgCompositeKey(input.organizationId, input.entryId), {
          entryId: input.entryId,
          queueName: input.queueName,
          organizationId: input.organizationId,
          changeRequestKey: input.changeRequestKey,
          referenceId: input.referenceId,
          status: 'offered',
          attempts: 0,
          escalatedToInbox: false,
          updatedAtMs: input.nowMs,
        })
        return { ...state, queueEntries: next }
      }),

    markQueueCompleted: (input) =>
      Ref.update(stateRef, (state) => {
        const key = orgCompositeKey(input.organizationId, input.entryId)
        const existing = state.queueEntries.get(key)
        if (existing === undefined) {
          return state
        }
        const next = new Map(state.queueEntries)
        next.set(key, {
          ...existing,
          status: 'completed',
          attempts: input.attempts,
          updatedAtMs: input.nowMs,
        })
        return { ...state, queueEntries: next }
      }),

    markQueueDeadLettered: (input) =>
      Ref.update(stateRef, (state) => {
        const key = orgCompositeKey(input.organizationId, input.entryId)
        const existing = state.queueEntries.get(key)
        if (existing === undefined) {
          return state
        }
        const next = new Map(state.queueEntries)
        next.set(key, {
          ...existing,
          status: 'dead_lettered',
          attempts: input.attempts,
          failureTag: input.failureTag,
          updatedAtMs: input.nowMs,
        })
        return { ...state, queueEntries: next }
      }),

    listUnescalatedDeadLetters: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Arr.filter(
            Arr.fromIterable(state.queueEntries.values()),
            (entry) =>
              entry.organizationId === input.organizationId &&
              entry.status === 'dead_lettered' &&
              !entry.escalatedToInbox,
          ),
        ),
      ),

    listStaleOffers: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Arr.filter(
            Arr.fromIterable(state.queueEntries.values()),
            (entry) =>
              entry.organizationId === input.organizationId &&
              entry.status === 'offered' &&
              entry.updatedAtMs <= input.staleBeforeMs,
          ),
        ),
      ),

    markDeadLetterEscalated: (input) =>
      Ref.update(stateRef, (state) => {
        const key = orgCompositeKey(input.organizationId, input.entryId)
        const existing = state.queueEntries.get(key)
        if (existing === undefined) {
          return state
        }
        const next = new Map(state.queueEntries)
        next.set(key, {
          ...existing,
          escalatedToInbox: true,
          updatedAtMs: input.nowMs,
        })
        return { ...state, queueEntries: next }
      }),

    recordSandboxQuarantine: (record) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.quarantined)
        next.set(
          orgCompositeKey(record.organizationId, record.sandboxId),
          record,
        )
        return { ...state, quarantined: next }
      }),

    isSandboxQuarantined: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          state.quarantined.has(
            orgCompositeKey(input.organizationId, input.sandboxId),
          ),
        ),
      ),

    listQuarantinedSandboxes: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Arr.filter(
            Arr.fromIterable(state.quarantined.values()),
            (rec) => rec.organizationId === input.organizationId,
          ),
        ),
      ),
  }

  return {
    store,
    getQueueEntry: (organizationId: OrganizationId, entryId: QueueEntryId) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromNullishOr(
            state.queueEntries.get(orgCompositeKey(organizationId, entryId)),
          ),
        ),
      ),
  }
})

interface MeteringStoreState {
  readonly virtualKeys: ReadonlyMap<
    string,
    {
      readonly record: MeteringVirtualKeyRecord
      readonly secretHash: string
    }
  >
  readonly stopTimestamps: ReadonlyMap<string, ReadonlyArray<number>>
}

export const makeInMemoryMeteringStateStore: Effect.Effect<{
  readonly store: MeteringStateStoreShape
}> = Effect.gen(function* () {
  const stateRef = yield* Ref.make<MeteringStoreState>({
    virtualKeys: new Map(),
    stopTimestamps: new Map(),
  })

  const store: MeteringStateStoreShape = {
    saveVirtualKey: (input) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.virtualKeys)
        next.set(
          orgCompositeKey(
            input.record.organizationId,
            input.record.virtualKeyId,
          ),
          input,
        )
        return { ...state, virtualKeys: next }
      }),

    getVirtualKey: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromNullishOr(
            state.virtualKeys.get(
              orgCompositeKey(input.organizationId, input.virtualKeyId),
            ),
          ),
        ),
      ),

    revokeVirtualKeysForAttempt: (input) =>
      Ref.modify(stateRef, (state) => {
        const next = new Map(state.virtualKeys)
        let revokedCount = 0
        for (const [key, entry] of state.virtualKeys.entries()) {
          if (
            entry.record.organizationId === input.organizationId &&
            entry.record.attemptId === input.attemptId &&
            entry.record.revokedAtMs === undefined
          ) {
            revokedCount += 1
            next.set(key, {
              ...entry,
              record: {
                ...entry.record,
                revokedAtMs: input.revokedAtMs,
              },
            })
          }
        }
        return [revokedCount, { ...state, virtualKeys: next }] as const
      }),

    tryConsumeMcpStopQuota: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          { readonly allowed: boolean; readonly requestsInWindow: number },
          MeteringStoreState,
        ] => {
          const key = orgCompositeKey(
            input.organizationId,
            input.changeRequestKey,
          )
          const cutoff = input.nowMs - input.windowMs
          const existing = state.stopTimestamps.get(key) ?? []
          const kept = Arr.filter(existing, (ts) => ts >= cutoff)
          if (kept.length >= input.maxRequests) {
            // Do NOT insert rejected spam into the sliding window.
            const next = new Map(state.stopTimestamps)
            next.set(key, kept)
            return [
              { allowed: false, requestsInWindow: kept.length },
              { ...state, stopTimestamps: next },
            ]
          }
          const updated = [...kept, input.nowMs]
          const next = new Map(state.stopTimestamps)
          next.set(key, updated)
          return [
            { allowed: true, requestsInWindow: updated.length },
            { ...state, stopTimestamps: next },
          ]
        },
      ),
  }

  return { store }
})

interface DeviceVerificationStoreState {
  readonly dispatches: ReadonlyMap<string, DeviceVerificationDispatchRecord>
  readonly nonces: ReadonlyMap<string, ArtifactRedemptionNonceRecord>
}

export const makeInMemoryDeviceVerificationStateStore: Effect.Effect<{
  readonly store: DeviceVerificationStateStoreShape
}> = Effect.gen(function* () {
  const stateRef = yield* Ref.make<DeviceVerificationStoreState>({
    dispatches: new Map(),
    nonces: new Map(),
  })

  const store: DeviceVerificationStateStoreShape = {
    saveDispatchRecord: (record) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.dispatches)
        next.set(
          orgCompositeKey(record.organizationId, record.dispatchId),
          record,
        )
        return { ...state, dispatches: next }
      }),

    bindWorkflowRunIdOnce: (input) =>
      Ref.modify(stateRef, (state) => {
        const key = orgCompositeKey(input.organizationId, input.dispatchId)
        const existing = state.dispatches.get(key)
        if (existing === undefined || existing.workflowRunId !== undefined) {
          return [false, state] as const
        }
        const next = new Map(state.dispatches)
        next.set(key, { ...existing, workflowRunId: input.workflowRunId })
        return [true, { ...state, dispatches: next }] as const
      }),

    getDispatchRecord: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromNullishOr(
            state.dispatches.get(
              orgCompositeKey(input.organizationId, input.dispatchId),
            ),
          ),
        ),
      ),

    finalizeDispatchCallbackOnce: (input) =>
      Ref.modify(stateRef, (state) => {
        const key = orgCompositeKey(input.organizationId, input.dispatchId)
        const existing = state.dispatches.get(key)
        if (
          existing === undefined ||
          existing.callbackFinalizedAtMs !== undefined
        ) {
          return [false, state] as const
        }
        const next = new Map(state.dispatches)
        next.set(key, {
          ...existing,
          callbackFinalizedAtMs: input.finalizedAtMs,
        })
        return [true, { ...state, dispatches: next }] as const
      }),

    saveRedemptionNonce: (record) =>
      Ref.update(stateRef, (state) => {
        const next = new Map(state.nonces)
        next.set(orgCompositeKey(record.organizationId, record.nonceId), record)
        return { ...state, nonces: next }
      }),

    revokeNoncesForDispatch: (input) =>
      Ref.modify(stateRef, (state) => {
        const next = new Map(state.nonces)
        let revokedCount = 0
        for (const [key, rec] of state.nonces.entries()) {
          if (
            rec.organizationId === input.organizationId &&
            rec.dispatchId === input.dispatchId &&
            rec.consumedAtMs === undefined
          ) {
            revokedCount += 1
            next.set(key, { ...rec, consumedAtMs: input.revokedAtMs })
          }
        }
        return [revokedCount, { ...state, nonces: next }] as const
      }),

    consumeRedemptionNonceAtomic: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          ConsumeRedemptionNonceOutcome,
          DeviceVerificationStoreState,
        ] => {
          const key = orgCompositeKey(input.organizationId, input.nonceId)
          const existing = state.nonces.get(key)
          if (existing === undefined) {
            return [{ status: 'not_found' }, state]
          }
          // Check purpose and payload size BEFORE burning so mismatches never
          // destroy a valid unused nonce.
          const rejection = Match.value({
            alreadyConsumed: existing.consumedAtMs !== undefined,
            expired: input.nowMs > existing.expiresAtMs,
            wrongPurpose: existing.purpose !== input.expectedPurpose,
            tooLarge:
              input.payloadBytesLength !== undefined &&
              input.payloadBytesLength > existing.maxBytes,
          }).pipe(
            Match.when(
              { alreadyConsumed: true },
              () => ({ status: 'already_consumed' }) as const,
            ),
            Match.when(
              { expired: true },
              () => ({ status: 'expired' }) as const,
            ),
            Match.when(
              { wrongPurpose: true },
              () => ({ status: 'purpose_mismatch' }) as const,
            ),
            Match.when(
              { tooLarge: true },
              () => ({ status: 'payload_too_large' }) as const,
            ),
            Match.orElse(() => undefined),
          )
          if (rejection !== undefined) {
            return [rejection, state]
          }
          const consumed: ArtifactRedemptionNonceRecord = {
            ...existing,
            consumedAtMs: input.nowMs,
          }
          const next = new Map(state.nonces)
          next.set(key, consumed)
          return [
            { status: 'consumed', record: consumed },
            { ...state, nonces: next },
          ]
        },
      ),
  }

  return { store }
})
