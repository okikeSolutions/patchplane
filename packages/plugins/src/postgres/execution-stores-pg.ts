import * as Arr from 'effect/Array'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { SqlClient, SqlSchema } from 'effect/sql'
import {
  type ConsumeRedemptionNonceOutcome,
  DeviceVerificationStateStore,
  type DeviceVerificationStateStoreShape,
} from '@patchplane/core/ports/DeviceRunnerPort'
import {
  MeteringStateStore,
  type MeteringStateStoreShape,
} from '@patchplane/core/ports/MeteringGatewayPort'
import {
  type PersistedQueueLedgerEntry,
  WorkflowQueueLedgerPort,
  type WorkflowQueueLedgerPortShape,
} from '@patchplane/core/ports/WorkflowQueueLedgerPort'
import { StoragePersistenceError } from '@patchplane/domain/errors'
import {
  AttemptId,
  ChangeRequestKey,
  CommitSha,
  DeviceDispatchId,
  OrganizationId,
  QueueEntryId,
  RedemptionNonceId,
  SandboxId,
  Sha256Hex,
  VirtualKeyId,
} from '@patchplane/domain/ids'
import {
  type ArtifactRedemptionNonceRecord,
  ArtifactRedemptionPurpose,
  type DeviceVerificationDispatchRecord,
  type MeteringVirtualKeyRecord,
} from '@patchplane/domain/metering'
import {
  type SandboxQuarantineRecord,
  SandboxRawState,
} from '@patchplane/domain/sandbox'
import { withObservedSpan } from '@patchplane/observability/Observability'
import {
  PgBigIntNonNegInt,
  PgBigIntPosInt,
  PgBigIntSafeInt,
} from './pg-codecs.ts'
import { withTenantTransaction } from './rls.ts'

const mapPersistenceError = (operation: string) =>
  Effect.mapError((err: { readonly _tag: string }) =>
    StoragePersistenceError.make({
      operation,
      errorTag: err._tag,
    }),
  )

// ============================================================================
// 1. WorkflowQueueLedgerPgLive (persisted_queue_ledger + sandbox_quarantine_records)
// ============================================================================

const QueueLedgerRowSchema = Schema.Struct({
  queue_item_id: QueueEntryId,
  queue_name: Schema.NonEmptyString,
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  reference_id: Schema.NullOr(Schema.String),
  status: Schema.Literals([
    'offered',
    'enqueued',
    'completed',
    'dead_lettered',
  ]),
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failure_error_tag: Schema.NullOr(Schema.String),
  escalated_to_inbox: Schema.Boolean,
  updated_at_ms: PgBigIntSafeInt,
})
type QueueLedgerRow = typeof QueueLedgerRowSchema.Type

const QuarantineRowSchema = Schema.Struct({
  sandbox_id: SandboxId,
  provider: Schema.NonEmptyString,
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  attempt_id: AttemptId,
  last_observed_state: SandboxRawState,
  reason: Schema.NonEmptyString,
  quarantined_at_ms: PgBigIntNonNegInt,
})
type QuarantineRow = typeof QuarantineRowSchema.Type

const ExistsRowSchema = Schema.Struct({
  present: Schema.Int,
})

const mapQueueLedgerRow = (row: QueueLedgerRow): PersistedQueueLedgerEntry => {
  const status = Match.value(row.status).pipe(
    Match.when('enqueued', () => 'offered' as const),
    Match.orElse((normalized) => normalized),
  )
  const optionalFailureTag = Match.value(row.failure_error_tag).pipe(
    Match.when(Match.null, () => ({})),
    Match.orElse((failureTag) => ({ failureTag })),
  )
  return {
    entryId: row.queue_item_id,
    queueName: row.queue_name,
    organizationId: row.organization_id,
    changeRequestKey: row.change_request_key,
    referenceId: row.reference_id ?? String(row.queue_item_id),
    status,
    attempts: row.attempts,
    ...optionalFailureTag,
    escalatedToInbox: row.escalated_to_inbox,
    updatedAtMs: row.updated_at_ms,
  }
}

const mapQuarantineRow = (row: QuarantineRow): SandboxQuarantineRecord => ({
  sandboxId: row.sandbox_id,
  provider: row.provider,
  organizationId: row.organization_id,
  changeRequestKey: row.change_request_key,
  attemptId: row.attempt_id,
  lastObservedState: row.last_observed_state,
  reason: row.reason,
  quarantinedAtMs: row.quarantined_at_ms,
})

/**
 * PostgreSQL 17 implementation of `WorkflowQueueLedgerPort` enforcing
 * transaction-scoped `FORCE ROW LEVEL SECURITY` (`withTenantTransaction`) over
 * `persisted_queue_ledger` and append-only `sandbox_quarantine_records`.
 *
 * @stability unstable
 */
export const WorkflowQueueLedgerPgLive: Layer.Layer<
  WorkflowQueueLedgerPort,
  never,
  SqlClient.SqlClient
> = Layer.effect(
  WorkflowQueueLedgerPort,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const findUnescalatedDeadLetters = SqlSchema.findAll({
      Request: OrganizationId,
      Result: QueueLedgerRowSchema,
      execute: (organizationId) => sql`
        SELECT
          queue_item_id,
          queue_name,
          organization_id,
          change_request_key,
          reference_id,
          status,
          attempts,
          failure_error_tag,
          escalated_to_inbox,
          updated_at_ms
        FROM persisted_queue_ledger
        WHERE organization_id = ${organizationId}
          AND status = 'dead_lettered'
          AND escalated_to_inbox = FALSE
        ORDER BY updated_at_ms ASC, queue_item_id ASC
      `,
    })

    const findStaleOffers = SqlSchema.findAll({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        staleBeforeMs: Schema.Int,
      }),
      Result: QueueLedgerRowSchema,
      execute: ({ organizationId, staleBeforeMs }) => sql`
        SELECT
          queue_item_id,
          queue_name,
          organization_id,
          change_request_key,
          reference_id,
          status,
          attempts,
          failure_error_tag,
          escalated_to_inbox,
          updated_at_ms
        FROM persisted_queue_ledger
        WHERE organization_id = ${organizationId}
          AND status IN ('offered', 'enqueued')
          AND updated_at_ms <= ${staleBeforeMs}
        ORDER BY updated_at_ms ASC, queue_item_id ASC
      `,
    })

    const checkQuarantined = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        sandboxId: SandboxId,
      }),
      Result: ExistsRowSchema,
      execute: ({ organizationId, sandboxId }) => sql`
        SELECT 1::int AS present
        FROM sandbox_quarantine_records
        WHERE organization_id = ${organizationId}
          AND sandbox_id = ${sandboxId}
        LIMIT 1
      `,
    })

    const findQuarantined = SqlSchema.findAll({
      Request: OrganizationId,
      Result: QuarantineRowSchema,
      execute: (organizationId) => sql`
        SELECT
          sandbox_id,
          provider,
          organization_id,
          change_request_key,
          attempt_id,
          last_observed_state,
          reason,
          quarantined_at_ms
        FROM sandbox_quarantine_records
        WHERE organization_id = ${organizationId}
        ORDER BY quarantined_at_ms ASC, sandbox_id ASC
      `,
    })

    const service: WorkflowQueueLedgerPortShape = {
      recordQueueOffer: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: sql`
            INSERT INTO persisted_queue_ledger (
              organization_id,
              queue_item_id,
              queue_name,
              change_request_key,
              reference_id,
              status,
              attempts,
              failure_error_tag,
              escalated_to_inbox,
              updated_at_ms
            )
            VALUES (
              ${input.organizationId},
              ${input.entryId},
              ${input.queueName},
              ${input.changeRequestKey},
              ${input.referenceId},
              'offered',
              0,
              NULL,
              FALSE,
              ${input.nowMs}
            )
            ON CONFLICT (organization_id, queue_item_id) DO NOTHING
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.recordQueueOffer'),
          withObservedSpan('WorkflowQueueLedgerPg.recordQueueOffer', {
            organizationId: input.organizationId,
            entryId: input.entryId,
          }),
        ),

      markQueueCompleted: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: sql`
            UPDATE persisted_queue_ledger
            SET
              status = 'completed',
              attempts = ${input.attempts},
              updated_at_ms = ${input.nowMs}
            WHERE organization_id = ${input.organizationId}
              AND queue_item_id = ${input.entryId}
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.markQueueCompleted'),
          withObservedSpan('WorkflowQueueLedgerPg.markQueueCompleted', {
            organizationId: input.organizationId,
            entryId: input.entryId,
          }),
        ),

      markQueueDeadLettered: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: sql`
            UPDATE persisted_queue_ledger
            SET
              status = 'dead_lettered',
              attempts = ${input.attempts},
              failure_error_tag = ${input.failureTag},
              updated_at_ms = ${input.nowMs}
            WHERE organization_id = ${input.organizationId}
              AND queue_item_id = ${input.entryId}
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.markQueueDeadLettered'),
          withObservedSpan('WorkflowQueueLedgerPg.markQueueDeadLettered', {
            organizationId: input.organizationId,
            entryId: input.entryId,
          }),
        ),

      listUnescalatedDeadLetters: ({ organizationId }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: findUnescalatedDeadLetters(organizationId).pipe(
            Effect.map(Arr.map(mapQueueLedgerRow)),
          ),
        }).pipe(
          mapPersistenceError(
            'WorkflowQueueLedgerPg.listUnescalatedDeadLetters',
          ),
          withObservedSpan('WorkflowQueueLedgerPg.listUnescalatedDeadLetters', {
            organizationId,
          }),
        ),

      listStaleOffers: ({ organizationId, staleBeforeMs }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: findStaleOffers({ organizationId, staleBeforeMs }).pipe(
            Effect.map(Arr.map(mapQueueLedgerRow)),
          ),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.listStaleOffers'),
          withObservedSpan('WorkflowQueueLedgerPg.listStaleOffers', {
            organizationId,
          }),
        ),

      markDeadLetterEscalated: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: sql`
            UPDATE persisted_queue_ledger
            SET
              escalated_to_inbox = TRUE,
              updated_at_ms = ${input.nowMs}
            WHERE organization_id = ${input.organizationId}
              AND queue_item_id = ${input.entryId}
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.markDeadLetterEscalated'),
          withObservedSpan('WorkflowQueueLedgerPg.markDeadLetterEscalated', {
            organizationId: input.organizationId,
            entryId: input.entryId,
          }),
        ),

      recordSandboxQuarantine: (record) =>
        withTenantTransaction({
          sql,
          organizationId: record.organizationId,
          effect: sql`
            INSERT INTO sandbox_quarantine_records (
              sandbox_id,
              organization_id,
              provider,
              change_request_key,
              attempt_id,
              last_observed_state,
              reason,
              quarantined_at_ms
            )
            VALUES (
              ${record.sandboxId},
              ${record.organizationId},
              ${record.provider},
              ${record.changeRequestKey},
              ${record.attemptId},
              ${record.lastObservedState},
              ${record.reason},
              ${record.quarantinedAtMs}
            )
            ON CONFLICT (organization_id, sandbox_id) DO NOTHING
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.recordSandboxQuarantine'),
          withObservedSpan('WorkflowQueueLedgerPg.recordSandboxQuarantine', {
            organizationId: record.organizationId,
            sandboxId: record.sandboxId,
          }),
        ),

      isSandboxQuarantined: ({ organizationId, sandboxId }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: checkQuarantined({ organizationId, sandboxId }).pipe(
            Effect.map(Option.isSome),
          ),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.isSandboxQuarantined'),
          withObservedSpan('WorkflowQueueLedgerPg.isSandboxQuarantined', {
            organizationId,
            sandboxId,
          }),
        ),

      listQuarantinedSandboxes: ({ organizationId }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: findQuarantined(organizationId).pipe(
            Effect.map(Arr.map(mapQuarantineRow)),
          ),
        }).pipe(
          mapPersistenceError('WorkflowQueueLedgerPg.listQuarantinedSandboxes'),
          withObservedSpan('WorkflowQueueLedgerPg.listQuarantinedSandboxes', {
            organizationId,
          }),
        ),
    }

    return service
  }),
)

// ============================================================================
// 2. MeteringStateStorePgLive (metering_virtual_keys + mcp_stop_rate_limits)
// ============================================================================

const VirtualKeyRowSchema = Schema.Struct({
  virtual_key_id: VirtualKeyId,
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  attempt_id: AttemptId,
  secret_hash: Sha256Hex,
  issued_at_ms: PgBigIntNonNegInt,
  expires_at_ms: PgBigIntPosInt,
  revoked_at_ms: Schema.NullOr(PgBigIntNonNegInt),
})
type VirtualKeyRow = typeof VirtualKeyRowSchema.Type

const RevokedKeyIdRowSchema = Schema.Struct({
  virtual_key_id: VirtualKeyId,
})

const WindowCountRowSchema = Schema.Struct({
  request_count: PgBigIntNonNegInt,
})

const mapVirtualKeyRow = (
  row: VirtualKeyRow,
): {
  readonly record: MeteringVirtualKeyRecord
  readonly secretHash: string
} => {
  const optionalRevoked = Match.value(row.revoked_at_ms).pipe(
    Match.when(Match.null, () => ({})),
    Match.orElse((revokedAtMs) => ({ revokedAtMs })),
  )
  return {
    record: {
      virtualKeyId: row.virtual_key_id,
      organizationId: row.organization_id,
      changeRequestKey: row.change_request_key,
      attemptId: row.attempt_id,
      issuedAtMs: row.issued_at_ms,
      expiresAtMs: row.expires_at_ms,
      ...optionalRevoked,
    },
    secretHash: row.secret_hash,
  }
}

/**
 * PostgreSQL 17 implementation of `MeteringStateStore` backing attempt-scoped
 * virtual keys and serialized sliding-window MCP Stop rate limits under
 * `FORCE ROW LEVEL SECURITY`.
 *
 * @stability unstable
 */
export const MeteringStateStorePgLive: Layer.Layer<
  MeteringStateStore,
  never,
  SqlClient.SqlClient | SecureRandom.SecureRandom
> = Layer.effect(
  MeteringStateStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const secureRandom = yield* SecureRandom.SecureRandom

    const findVirtualKey = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        virtualKeyId: VirtualKeyId,
      }),
      Result: VirtualKeyRowSchema,
      execute: ({ organizationId, virtualKeyId }) => sql`
        SELECT
          virtual_key_id,
          organization_id,
          change_request_key,
          attempt_id,
          secret_hash,
          issued_at_ms,
          expires_at_ms,
          revoked_at_ms
        FROM metering_virtual_keys
        WHERE organization_id = ${organizationId}
          AND virtual_key_id = ${virtualKeyId}
        LIMIT 1
      `,
    })

    const revokeAttemptKeys = SqlSchema.findAll({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        attemptId: AttemptId,
        revokedAtMs: Schema.Int,
      }),
      Result: RevokedKeyIdRowSchema,
      execute: ({ organizationId, attemptId, revokedAtMs }) => sql`
        UPDATE metering_virtual_keys
        SET revoked_at_ms = ${revokedAtMs}
        WHERE organization_id = ${organizationId}
          AND attempt_id = ${attemptId}
          AND revoked_at_ms IS NULL
        RETURNING virtual_key_id
      `,
    })

    const countRecentStops = SqlSchema.findOne({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        windowStartMs: Schema.Int,
        nowMs: Schema.Int,
      }),
      Result: WindowCountRowSchema,
      execute: ({ organizationId, changeRequestKey, windowStartMs, nowMs }) =>
        sql`
        SELECT COUNT(*)::bigint AS request_count
        FROM mcp_stop_rate_limits
        WHERE organization_id = ${organizationId}
          AND change_request_key = ${changeRequestKey}
          AND requested_at_ms >= ${windowStartMs}
          AND requested_at_ms <= ${nowMs}
      `,
    })

    const service: MeteringStateStoreShape = {
      saveVirtualKey: ({ record, secretHash }) =>
        withTenantTransaction({
          sql,
          organizationId: record.organizationId,
          effect: sql`
            INSERT INTO metering_virtual_keys (
              virtual_key_id,
              organization_id,
              change_request_key,
              attempt_id,
              secret_hash,
              issued_at_ms,
              expires_at_ms,
              revoked_at_ms
            )
            VALUES (
              ${record.virtualKeyId},
              ${record.organizationId},
              ${record.changeRequestKey},
              ${record.attemptId},
              ${secretHash},
              ${record.issuedAtMs},
              ${record.expiresAtMs},
              ${record.revokedAtMs ?? null}
            )
            ON CONFLICT (organization_id, virtual_key_id) DO NOTHING
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError('MeteringStateStorePg.saveVirtualKey'),
          withObservedSpan('MeteringStateStorePg.saveVirtualKey', {
            organizationId: record.organizationId,
            virtualKeyId: record.virtualKeyId,
          }),
        ),

      getVirtualKey: ({ organizationId, virtualKeyId }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: findVirtualKey({ organizationId, virtualKeyId }).pipe(
            Effect.map(Option.map(mapVirtualKeyRow)),
          ),
        }).pipe(
          mapPersistenceError('MeteringStateStorePg.getVirtualKey'),
          withObservedSpan('MeteringStateStorePg.getVirtualKey', {
            organizationId,
            virtualKeyId,
          }),
        ),

      revokeVirtualKeysForAttempt: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: revokeAttemptKeys(input).pipe(
            Effect.map((rows) => rows.length),
          ),
        }).pipe(
          mapPersistenceError(
            'MeteringStateStorePg.revokeVirtualKeysForAttempt',
          ),
          withObservedSpan('MeteringStateStorePg.revokeVirtualKeysForAttempt', {
            organizationId: input.organizationId,
            attemptId: input.attemptId,
          }),
        ),

      tryConsumeMcpStopQuota: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            // Serialize concurrent MCP Stop attempts per ChangeRequest row
            yield* sql`
              SELECT 1
              FROM change_requests
              WHERE organization_id = ${input.organizationId}
                AND change_request_key = ${input.changeRequestKey}
              FOR UPDATE
            `
            const windowStartMs = Math.max(0, input.nowMs - input.windowMs)
            const counted = yield* countRecentStops({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              windowStartMs,
              nowMs: input.nowMs,
            })
            if (counted.request_count >= input.maxRequests) {
              return {
                allowed: false,
                requestsInWindow: counted.request_count,
              }
            }
            const requestId = yield* secureRandom.uuidV7()
            yield* sql`
              INSERT INTO mcp_stop_rate_limits (
                request_id,
                organization_id,
                change_request_key,
                requested_at_ms
              )
              VALUES (
                ${`stop_${requestId}`},
                ${input.organizationId},
                ${input.changeRequestKey},
                ${input.nowMs}
              )
            `
            return {
              allowed: true,
              requestsInWindow: counted.request_count + 1,
            }
          }),
        }).pipe(
          mapPersistenceError('MeteringStateStorePg.tryConsumeMcpStopQuota'),
          withObservedSpan('MeteringStateStorePg.tryConsumeMcpStopQuota', {
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
          }),
        ),
    }

    return service
  }),
)

// ============================================================================
// 3. DeviceVerificationStateStorePgLive (device_verification_dispatches + device_redemption_nonces)
// ============================================================================

const DeviceDispatchRowSchema = Schema.Struct({
  dispatch_id: DeviceDispatchId,
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  attempt_id: AttemptId,
  target_repo_visibility: Schema.Literals(['private', 'public']),
  runner_repo_is_dedicated_private: Schema.Boolean,
  workflow_id: Schema.NonEmptyString,
  dispatched_default_branch_sha: CommitSha,
  attempt_nonce: Schema.NonEmptyString,
  apk_sha256: Sha256Hex,
  driver_sha256: Sha256Hex,
  workflow_run_id: Schema.NullOr(PgBigIntPosInt),
  dispatched_at_ms: PgBigIntNonNegInt,
  callback_finalized_at_ms: Schema.NullOr(PgBigIntNonNegInt),
})
type DeviceDispatchRow = typeof DeviceDispatchRowSchema.Type

const DeviceNonceRowSchema = Schema.Struct({
  nonce_id: RedemptionNonceId,
  organization_id: OrganizationId,
  dispatch_id: DeviceDispatchId,
  attempt_id: AttemptId,
  purpose: ArtifactRedemptionPurpose,
  expected_sha256: Schema.NullOr(Sha256Hex),
  max_bytes: PgBigIntPosInt,
  issued_at_ms: PgBigIntNonNegInt,
  expires_at_ms: PgBigIntPosInt,
  consumed_at_ms: Schema.NullOr(PgBigIntNonNegInt),
})
type DeviceNonceRow = typeof DeviceNonceRowSchema.Type

const ReturningDispatchIdRowSchema = Schema.Struct({
  dispatch_id: DeviceDispatchId,
})

const ReturningNonceIdRowSchema = Schema.Struct({
  nonce_id: RedemptionNonceId,
})

const mapDeviceDispatchRow = (
  row: DeviceDispatchRow,
): DeviceVerificationDispatchRecord => {
  const optionalRunId = Match.value(row.workflow_run_id).pipe(
    Match.when(Match.null, () => ({})),
    Match.orElse((workflowRunId) => ({ workflowRunId })),
  )
  const optionalFinalized = Match.value(row.callback_finalized_at_ms).pipe(
    Match.when(Match.null, () => ({})),
    Match.orElse((callbackFinalizedAtMs) => ({ callbackFinalizedAtMs })),
  )
  return {
    dispatchId: row.dispatch_id,
    organizationId: row.organization_id,
    changeRequestKey: row.change_request_key,
    attemptId: row.attempt_id,
    targetRepoVisibility: row.target_repo_visibility,
    runnerRepoIsDedicatedPrivate: row.runner_repo_is_dedicated_private,
    workflowId: row.workflow_id,
    dispatchedDefaultBranchSha: row.dispatched_default_branch_sha,
    attemptNonce: row.attempt_nonce,
    apkSha256: row.apk_sha256,
    driverSha256: row.driver_sha256,
    ...optionalRunId,
    dispatchedAtMs: row.dispatched_at_ms,
    ...optionalFinalized,
  }
}

const mapDeviceNonceRow = (
  row: DeviceNonceRow,
): ArtifactRedemptionNonceRecord => {
  const optionalExpected = Match.value(row.expected_sha256).pipe(
    Match.when(Match.null, () => ({})),
    Match.orElse((expectedSha256) => ({ expectedSha256 })),
  )
  const optionalConsumed = Match.value(row.consumed_at_ms).pipe(
    Match.when(Match.null, () => ({})),
    Match.orElse((consumedAtMs) => ({ consumedAtMs })),
  )
  return {
    nonceId: row.nonce_id,
    organizationId: row.organization_id,
    dispatchId: row.dispatch_id,
    attemptId: row.attempt_id,
    purpose: row.purpose,
    ...optionalExpected,
    maxBytes: row.max_bytes,
    issuedAtMs: row.issued_at_ms,
    expiresAtMs: row.expires_at_ms,
    ...optionalConsumed,
  }
}

/**
 * PostgreSQL 17 implementation of `DeviceVerificationStateStore` enforcing
 * single-use Worker-mediated redemption nonces (`FOR UPDATE` validation before
 * burn) and single-finalization dispatch callbacks under
 * `FORCE ROW LEVEL SECURITY`.
 *
 * @stability unstable
 */
export const DeviceVerificationStateStorePgLive: Layer.Layer<
  DeviceVerificationStateStore,
  never,
  SqlClient.SqlClient
> = Layer.effect(
  DeviceVerificationStateStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const bindRunOnceQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        dispatchId: DeviceDispatchId,
        workflowRunId: Schema.Int,
      }),
      Result: ReturningDispatchIdRowSchema,
      execute: ({ organizationId, dispatchId, workflowRunId }) => sql`
        UPDATE device_verification_dispatches
        SET workflow_run_id = ${workflowRunId}
        WHERE organization_id = ${organizationId}
          AND dispatch_id = ${dispatchId}
          AND workflow_run_id IS NULL
        RETURNING dispatch_id
      `,
    })

    const findDispatchRecord = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        dispatchId: DeviceDispatchId,
      }),
      Result: DeviceDispatchRowSchema,
      execute: ({ organizationId, dispatchId }) => sql`
        SELECT
          dispatch_id,
          organization_id,
          change_request_key,
          attempt_id,
          target_repo_visibility,
          runner_repo_is_dedicated_private,
          workflow_id,
          dispatched_default_branch_sha,
          attempt_nonce,
          apk_sha256,
          driver_sha256,
          workflow_run_id,
          dispatched_at_ms,
          callback_finalized_at_ms
        FROM device_verification_dispatches
        WHERE organization_id = ${organizationId}
          AND dispatch_id = ${dispatchId}
        LIMIT 1
      `,
    })

    const finalizeCallbackOnceQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        dispatchId: DeviceDispatchId,
        finalizedAtMs: Schema.Int,
      }),
      Result: ReturningDispatchIdRowSchema,
      execute: ({ organizationId, dispatchId, finalizedAtMs }) => sql`
        UPDATE device_verification_dispatches
        SET callback_finalized_at_ms = ${finalizedAtMs}
        WHERE organization_id = ${organizationId}
          AND dispatch_id = ${dispatchId}
          AND callback_finalized_at_ms IS NULL
        RETURNING dispatch_id
      `,
    })

    const revokeDispatchNoncesQuery = SqlSchema.findAll({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        dispatchId: DeviceDispatchId,
        revokedAtMs: Schema.Int,
      }),
      Result: ReturningNonceIdRowSchema,
      execute: ({ organizationId, dispatchId, revokedAtMs }) => sql`
        UPDATE device_redemption_nonces
        SET consumed_at_ms = ${revokedAtMs}
        WHERE organization_id = ${organizationId}
          AND dispatch_id = ${dispatchId}
          AND consumed_at_ms IS NULL
        RETURNING nonce_id
      `,
    })

    const lockNonceForUpdate = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        nonceId: RedemptionNonceId,
      }),
      Result: DeviceNonceRowSchema,
      execute: ({ organizationId, nonceId }) => sql`
        SELECT
          nonce_id,
          organization_id,
          dispatch_id,
          attempt_id,
          purpose,
          expected_sha256,
          max_bytes,
          issued_at_ms,
          expires_at_ms,
          consumed_at_ms
        FROM device_redemption_nonces
        WHERE organization_id = ${organizationId}
          AND nonce_id = ${nonceId}
        FOR UPDATE
      `,
    })

    const service: DeviceVerificationStateStoreShape = {
      saveDispatchRecord: (record) =>
        withTenantTransaction({
          sql,
          organizationId: record.organizationId,
          effect: sql`
            INSERT INTO device_verification_dispatches (
              dispatch_id,
              organization_id,
              change_request_key,
              attempt_id,
              target_repo_visibility,
              runner_repo_is_dedicated_private,
              workflow_id,
              dispatched_default_branch_sha,
              attempt_nonce,
              apk_sha256,
              driver_sha256,
              workflow_run_id,
              dispatched_at_ms,
              callback_finalized_at_ms
            )
            VALUES (
              ${record.dispatchId},
              ${record.organizationId},
              ${record.changeRequestKey},
              ${record.attemptId},
              ${record.targetRepoVisibility},
              ${record.runnerRepoIsDedicatedPrivate},
              ${record.workflowId},
              ${record.dispatchedDefaultBranchSha},
              ${record.attemptNonce},
              ${record.apkSha256},
              ${record.driverSha256},
              ${record.workflowRunId ?? null},
              ${record.dispatchedAtMs},
              ${record.callbackFinalizedAtMs ?? null}
            )
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.saveDispatchRecord',
          ),
          withObservedSpan(
            'DeviceVerificationStateStorePg.saveDispatchRecord',
            {
              organizationId: record.organizationId,
              dispatchId: record.dispatchId,
            },
          ),
        ),

      bindWorkflowRunIdOnce: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: bindRunOnceQuery(input).pipe(Effect.map(Option.isSome)),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.bindWorkflowRunIdOnce',
          ),
          withObservedSpan(
            'DeviceVerificationStateStorePg.bindWorkflowRunIdOnce',
            {
              organizationId: input.organizationId,
              dispatchId: input.dispatchId,
            },
          ),
        ),

      getDispatchRecord: ({ organizationId, dispatchId }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: findDispatchRecord({ organizationId, dispatchId }).pipe(
            Effect.map(Option.map(mapDeviceDispatchRow)),
          ),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.getDispatchRecord',
          ),
          withObservedSpan('DeviceVerificationStateStorePg.getDispatchRecord', {
            organizationId,
            dispatchId,
          }),
        ),

      finalizeDispatchCallbackOnce: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: finalizeCallbackOnceQuery(input).pipe(
            Effect.map(Option.isSome),
          ),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.finalizeDispatchCallbackOnce',
          ),
          withObservedSpan(
            'DeviceVerificationStateStorePg.finalizeDispatchCallbackOnce',
            {
              organizationId: input.organizationId,
              dispatchId: input.dispatchId,
            },
          ),
        ),

      saveRedemptionNonce: (record) =>
        withTenantTransaction({
          sql,
          organizationId: record.organizationId,
          effect: sql`
            INSERT INTO device_redemption_nonces (
              nonce_id,
              organization_id,
              dispatch_id,
              attempt_id,
              purpose,
              expected_sha256,
              max_bytes,
              issued_at_ms,
              expires_at_ms,
              consumed_at_ms
            )
            VALUES (
              ${record.nonceId},
              ${record.organizationId},
              ${record.dispatchId},
              ${record.attemptId},
              ${record.purpose},
              ${record.expectedSha256 ?? null},
              ${record.maxBytes},
              ${record.issuedAtMs},
              ${record.expiresAtMs},
              ${record.consumedAtMs ?? null}
            )
          `.pipe(Effect.asVoid),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.saveRedemptionNonce',
          ),
          withObservedSpan(
            'DeviceVerificationStateStorePg.saveRedemptionNonce',
            {
              organizationId: record.organizationId,
              nonceId: record.nonceId,
            },
          ),
        ),

      revokeNoncesForDispatch: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: revokeDispatchNoncesQuery(input).pipe(
            Effect.map((rows) => rows.length),
          ),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.revokeNoncesForDispatch',
          ),
          withObservedSpan(
            'DeviceVerificationStateStorePg.revokeNoncesForDispatch',
            {
              organizationId: input.organizationId,
              dispatchId: input.dispatchId,
            },
          ),
        ),

      consumeRedemptionNonceAtomic: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const locked = yield* lockNonceForUpdate({
              organizationId: input.organizationId,
              nonceId: input.nonceId,
            })
            if (Option.isNone(locked)) {
              const notFound: ConsumeRedemptionNonceOutcome = {
                status: 'not_found',
              }
              return notFound
            }
            const existing = mapDeviceNonceRow(locked.value)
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
              return rejection
            }
            yield* sql`
              UPDATE device_redemption_nonces
              SET consumed_at_ms = ${input.nowMs}
              WHERE organization_id = ${input.organizationId}
                AND nonce_id = ${input.nonceId}
                AND consumed_at_ms IS NULL
            `
            const consumed: ConsumeRedemptionNonceOutcome = {
              status: 'consumed',
              record: {
                ...existing,
                consumedAtMs: input.nowMs,
              },
            }
            return consumed
          }),
        }).pipe(
          mapPersistenceError(
            'DeviceVerificationStateStorePg.consumeRedemptionNonceAtomic',
          ),
          withObservedSpan(
            'DeviceVerificationStateStorePg.consumeRedemptionNonceAtomic',
            {
              organizationId: input.organizationId,
              nonceId: input.nonceId,
            },
          ),
        ),
    }

    return service
  }),
)

/**
 * Composed PostgreSQL 17 execution-plane state-store layer providing
 * `WorkflowQueueLedgerPort`, `MeteringStateStore`, and
 * `DeviceVerificationStateStore`.
 *
 * @stability unstable
 */
export const ExecutionStoresPgLive = Layer.mergeAll(
  WorkflowQueueLedgerPgLive,
  MeteringStateStorePgLive,
  DeviceVerificationStateStorePgLive,
)
