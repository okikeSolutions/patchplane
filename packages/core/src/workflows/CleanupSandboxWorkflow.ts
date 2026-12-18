import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Activity from 'effect/workflow/Activity'
import * as Workflow from 'effect/workflow/Workflow'
import { WorkflowControlError } from '@patchplane/domain/errors'
import {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  SandboxId,
} from '@patchplane/domain/ids'
import { SANDBOX_CLEANUP_BUDGET_MS } from '@patchplane/domain/sandbox'
import { reportDefectIfConfigured } from '@patchplane/observability/DefectReporter'
import { WorkflowQueueLedgerPort } from '../ports/WorkflowQueueLedgerPort.ts'
import { SandboxSecurityService } from '../services/SandboxSecurityService.ts'

export const CleanupSandboxPayload = Schema.Struct({
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  sandboxId: SandboxId,
})
export type CleanupSandboxPayload = typeof CleanupSandboxPayload.Type

export const CleanupSandboxResult = Schema.Struct({
  sandboxId: SandboxId,
  status: Schema.Literals(['confirmed_deleted', 'quarantined']),
})
export type CleanupSandboxResult = typeof CleanupSandboxResult.Type

/**
 * Dedicated detached sandbox cleanup workflow keyed by `sandboxId`
 * (ADR 0012 §3.5 / S-08).
 *
 * Enforces its own bounded 5-minute allowance (`SANDBOX_CLEANUP_BUDGET_MS`),
 * quarantining the sandbox if cleanup fails or times out, and scrubs any
 * defect to a fixed `WorkflowControlError` tag so cleanup survives parent
 * `VerificationAttemptWorkflow` cancellation or interruption.
 *
 * @stability unstable
 */
export const CleanupSandboxWorkflow = Workflow.make('CleanupSandbox', {
  payload: CleanupSandboxPayload,
  idempotencyKey: (payload) => `${payload.organizationId}:${payload.sandboxId}`,
  success: CleanupSandboxResult,
  error: WorkflowControlError,
})

/** @stability unstable */
export const CleanupSandboxWorkflowLayer = CleanupSandboxWorkflow.toLayer(
  Effect.fn('CleanupSandboxWorkflow.execute')(function* (payload) {
    const sandboxSecurity = yield* SandboxSecurityService
    const ledger = yield* WorkflowQueueLedgerPort

    return yield* Activity.make({
      name: 'destroy-or-quarantine-sandbox',
      success: CleanupSandboxResult,
      error: WorkflowControlError,
      execute: sandboxSecurity
        .destroyOrQuarantine({
          organizationId: payload.organizationId,
          changeRequestKey: payload.changeRequestKey,
          attemptId: payload.attemptId,
          sandboxId: payload.sandboxId,
        })
        .pipe(
          Effect.timeoutOption(Duration.millis(SANDBOX_CLEANUP_BUDGET_MS)),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((nowMs) =>
                    ledger.recordSandboxQuarantine({
                      sandboxId: payload.sandboxId,
                      provider: 'unknown',
                      organizationId: payload.organizationId,
                      changeRequestKey: payload.changeRequestKey,
                      attemptId: payload.attemptId,
                      lastObservedState: 'destroying',
                      reason: 'cleanup_timeout_exceeded',
                      quarantinedAtMs: nowMs,
                    }),
                  ),
                  Effect.as({
                    sandboxId: payload.sandboxId,
                    status: 'quarantined' as const,
                  }),
                ),
              onSome: (result) =>
                Effect.succeed({
                  sandboxId: payload.sandboxId,
                  status: result.status,
                }),
            }),
          ),
          Effect.mapError(() =>
            WorkflowControlError.make({ tag: 'cleanup_failed_quarantined' }),
          ),
          Effect.catchDefect((defect) =>
            reportDefectIfConfigured({
              operation: 'CleanupSandboxWorkflow.destroyOrQuarantine',
              cause: Cause.die(defect),
              attributes: {
                organizationId: payload.organizationId,
                sandboxId: payload.sandboxId,
              },
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  WorkflowControlError.make({
                    tag: 'cleanup_failed_quarantined',
                  }),
                ),
              ),
            ),
          ),
        ),
    })
  }),
)
