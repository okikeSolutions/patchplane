import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type { StoragePersistenceError } from '@patchplane/domain/errors'
import type {
  ChangeRequestKey,
  OrganizationId,
  QueueEntryId,
  SandboxId,
} from '@patchplane/domain/ids'
import type { SandboxQuarantineRecord } from '@patchplane/domain/sandbox'

export interface PersistedQueueLedgerEntry {
  readonly entryId: QueueEntryId
  readonly queueName: string
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly referenceId: string
  readonly status: 'offered' | 'completed' | 'dead_lettered'
  readonly attempts: number
  readonly failureTag?: string
  readonly escalatedToInbox: boolean
  readonly updatedAtMs: number
}

/**
 * PostgreSQL-backed ledger for `PersistedQueue` dead-letter escalation and
 * sandbox quarantine tracking (ADR 0011 §1, §6 / S-08, S-15).
 */
export interface WorkflowQueueLedgerPortShape {
  readonly recordQueueOffer: (input: {
    readonly entryId: QueueEntryId
    readonly queueName: string
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly referenceId: string
    readonly nowMs: number
  }) => Effect.Effect<void, StoragePersistenceError>

  readonly markQueueCompleted: (input: {
    readonly organizationId: OrganizationId
    readonly entryId: QueueEntryId
    readonly attempts: number
    readonly nowMs: number
  }) => Effect.Effect<void, StoragePersistenceError>

  readonly markQueueDeadLettered: (input: {
    readonly organizationId: OrganizationId
    readonly entryId: QueueEntryId
    readonly attempts: number
    readonly failureTag: string
    readonly nowMs: number
  }) => Effect.Effect<void, StoragePersistenceError>

  readonly listUnescalatedDeadLetters: (input: {
    readonly organizationId: OrganizationId
  }) => Effect.Effect<
    ReadonlyArray<PersistedQueueLedgerEntry>,
    StoragePersistenceError
  >

  /**
   * Lists entries stuck in `'offered'` older than `staleBeforeMs` so silent
   * `PersistedQueue` schema-decode drops (which never invoke `take`) are
   * caught and escalated to the Decision Inbox (ADR 0011 §1 / S-15).
   */
  readonly listStaleOffers: (input: {
    readonly organizationId: OrganizationId
    readonly staleBeforeMs: number
  }) => Effect.Effect<
    ReadonlyArray<PersistedQueueLedgerEntry>,
    StoragePersistenceError
  >

  readonly markDeadLetterEscalated: (input: {
    readonly organizationId: OrganizationId
    readonly entryId: QueueEntryId
    readonly nowMs: number
  }) => Effect.Effect<void, StoragePersistenceError>

  readonly recordSandboxQuarantine: (
    record: SandboxQuarantineRecord,
  ) => Effect.Effect<void, StoragePersistenceError>

  readonly isSandboxQuarantined: (input: {
    readonly organizationId: OrganizationId
    readonly sandboxId: SandboxId
  }) => Effect.Effect<boolean, StoragePersistenceError>

  readonly listQuarantinedSandboxes: (input: {
    readonly organizationId: OrganizationId
  }) => Effect.Effect<
    ReadonlyArray<SandboxQuarantineRecord>,
    StoragePersistenceError
  >
}

export class WorkflowQueueLedgerPort extends Context.Service<
  WorkflowQueueLedgerPort,
  WorkflowQueueLedgerPortShape
>()('@patchplane/core/ports/WorkflowQueueLedgerPort') {}
