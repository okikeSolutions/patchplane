import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as PersistedQueue from 'effect/persistence/PersistedQueue'
import type * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import {
  type StoragePersistenceError,
  WorkflowControlError,
} from '@patchplane/domain/errors'
import {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  QueueEntryId,
} from '@patchplane/domain/ids'
import { reportDefectIfConfigured } from '@patchplane/observability/DefectReporter'
import { recordQueueDeadLettered } from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import {
  type PersistedQueueLedgerEntry,
  WorkflowQueueLedgerPort,
} from '../ports/WorkflowQueueLedgerPort.ts'

/**
 * Reference-only verification queue element schema (ADR 0011 §1, §2 / S-15).
 * Carries ONLY opaque IDs — never untrusted PR text, diffs, or credentials.
 */
export const VerificationQueueItem = Schema.Struct({
  entryId: QueueEntryId,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
})
export type VerificationQueueItem = typeof VerificationQueueItem.Type

export const VERIFICATION_QUEUE_NAME = 'patchplane.verification.attempts'
export const VERIFICATION_QUEUE_MAX_ATTEMPTS = 2

/**
 * Creates Patchplane's hardened `PersistedQueue` for verification dispatch
 * (ADR 0011 §1 / S-15):
 * - Records every offer in PostgreSQL before returning.
 * - Explicitly pins `deduplicate: 'untilRemoved'` (NEVER `'untilExecuted'`).
 * - Captures BOTH typed failures AND defects (`Cause.die`) on final attempt,
 *   persisting only fixed error tags to PostgreSQL BEFORE returning a scrubbed
 *   `WorkflowControlError({ tag: 'queue_dead_lettered' })` into queue storage.
 * - If PostgreSQL ledger persistence fails on the final attempt, interrupts
 *   cleanly so `PersistedQueueStore` releases without marking terminally failed.
 * - Exposes `reconcileStaleOffersToInbox` to catch silent schema-decode drops
 *   that `PersistedQueue.take` discards before invoking the handler callback.
 *
 * @stability unstable
 */
export const makeHardenedVerificationQueue = (options?: {
  readonly retrySchedule?: Schedule.Schedule<unknown, number>
}) =>
  Effect.gen(function* () {
    const optionalSchedule = Match.value(options?.retrySchedule).pipe(
      Match.when(Match.undefined, () => ({})),
      Match.orElse((retrySchedule) => ({ retrySchedule })),
    )
    const queue = yield* PersistedQueue.make({
      name: VERIFICATION_QUEUE_NAME,
      schema: VerificationQueueItem,
      maxAttempts: VERIFICATION_QUEUE_MAX_ATTEMPTS,
      ...optionalSchedule,
    })
    const ledger = yield* WorkflowQueueLedgerPort

    const offerReference = (item: VerificationQueueItem) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        yield* ledger.recordQueueOffer({
          entryId: item.entryId,
          queueName: VERIFICATION_QUEUE_NAME,
          organizationId: item.organizationId,
          changeRequestKey: item.changeRequestKey,
          referenceId: item.attemptId,
          nowMs,
        })
        // S-15: strictly 'untilRemoved' — never 'untilExecuted' on verification queues.
        return yield* queue
          .offer(item, {
            id: item.entryId,
            deduplicate: 'untilRemoved',
          })
          .pipe(
            withObservedSpan('QueueDeadLetterService.offerReference', {
              organizationId: item.organizationId,
              entryId: item.entryId,
            }),
          )
      })

    const takeWithDeadLetterLedger = <
      A,
      E extends { readonly _tag: string },
      R,
    >(
      handler: (
        item: VerificationQueueItem,
        metadata: { readonly id: string; readonly attempts: number },
      ) => Effect.Effect<A, E, R>,
    ) =>
      queue.take((item, metadata) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(handler(item, metadata))
          const nowMs = yield* Clock.currentTimeMillis

          if (Exit.isSuccess(exit)) {
            yield* ledger.markQueueCompleted({
              organizationId: item.organizationId,
              entryId: item.entryId,
              attempts: metadata.attempts,
              nowMs,
            })
            return exit.value
          }

          // Pure interrupts release the item back to PersistedQueueStore without
          // consuming an attempt; never mark them dead-lettered.
          if (Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          const failureTag = exit.cause.pipe(
            Cause.findErrorOption,
            Option.match({
              onNone: () => 'unexpected_defect',
              onSome: (err) => err._tag,
            }),
          )

          if (Cause.hasDies(exit.cause)) {
            yield* reportDefectIfConfigured({
              operation: 'QueueDeadLetterService.take',
              cause: exit.cause,
              attributes: {
                organizationId: item.organizationId,
                entryId: item.entryId,
                attempts: metadata.attempts,
              },
            })
          }

          const isFinalAttempt =
            metadata.attempts >= VERIFICATION_QUEUE_MAX_ATTEMPTS
          if (isFinalAttempt) {
            // Persist final-attempt failure tag in PostgreSQL BEFORE failing/acking.
            // If Postgres itself fails, interrupt so PersistedQueue releases without
            // permanently dropping the element.
            const ledgerSaved = yield* ledger
              .markQueueDeadLettered({
                organizationId: item.organizationId,
                entryId: item.entryId,
                attempts: metadata.attempts,
                failureTag,
                nowMs,
              })
              .pipe(
                Effect.as(true),
                Effect.catchTag('StoragePersistenceError', () =>
                  Effect.succeed(false),
                ),
              )
            if (!ledgerSaved) {
              return yield* Effect.interrupt
            }
            yield* recordQueueDeadLettered(VERIFICATION_QUEUE_NAME)
          }

          // Encode ONLY a fixed domain error tag into PersistedQueue storage (ADR 0012 §3.6).
          return yield* WorkflowControlError.make({
            tag: 'queue_dead_lettered',
          })
        }),
      )

    const escalateDeadLettersToInbox = (input: {
      readonly organizationId: OrganizationId
      readonly onEscalate: (
        entry: PersistedQueueLedgerEntry,
      ) => Effect.Effect<void, StoragePersistenceError>
    }) =>
      Effect.gen(function* () {
        const pending = yield* ledger.listUnescalatedDeadLetters({
          organizationId: input.organizationId,
        })
        const escalatedIds = yield* Effect.forEach(
          pending,
          (entry) =>
            Effect.gen(function* () {
              yield* input.onEscalate(entry)
              const nowMs = yield* Clock.currentTimeMillis
              yield* ledger.markDeadLetterEscalated({
                organizationId: input.organizationId,
                entryId: entry.entryId,
                nowMs,
              })
              return entry.entryId
            }),
          { concurrency: 1 },
        )
        return { escalatedCount: escalatedIds.length, escalatedIds }
      })

    const reconcileStaleOffersToInbox = (input: {
      readonly organizationId: OrganizationId
      readonly maxOfferAgeMs: number
      readonly onEscalate: (
        entry: PersistedQueueLedgerEntry,
      ) => Effect.Effect<void, StoragePersistenceError>
    }) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        const staleOffers = yield* ledger.listStaleOffers({
          organizationId: input.organizationId,
          staleBeforeMs: nowMs - input.maxOfferAgeMs,
        })
        const escalatedIds = yield* Effect.forEach(
          staleOffers,
          (entry) =>
            Effect.gen(function* () {
              yield* ledger.markQueueDeadLettered({
                organizationId: input.organizationId,
                entryId: entry.entryId,
                attempts: entry.attempts,
                failureTag: 'stale_offer_or_decode_drop',
                nowMs,
              })
              yield* recordQueueDeadLettered(VERIFICATION_QUEUE_NAME)
              yield* input.onEscalate({
                ...entry,
                status: 'dead_lettered',
                failureTag: 'stale_offer_or_decode_drop',
              })
              yield* ledger.markDeadLetterEscalated({
                organizationId: input.organizationId,
                entryId: entry.entryId,
                nowMs,
              })
              return entry.entryId
            }),
          { concurrency: 1 },
        )
        return { escalatedCount: escalatedIds.length, escalatedIds }
      })

    return {
      offerReference,
      takeWithDeadLetterLedger,
      escalateDeadLettersToInbox,
      reconcileStaleOffersToInbox,
    } as const
  })
