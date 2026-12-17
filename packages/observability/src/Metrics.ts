import * as Effect from 'effect/Effect'
import * as Metric from 'effect/Metric'
import type { AttemptOutcome, InterfaceSurface } from '@patchplane/domain/ids'

const DURATION_MS_BOUNDARIES: ReadonlyArray<number> = [
  10, 50, 100, 250, 500, 1_000, 2_500, 5_000, 15_000, 30_000, 60_000, 300_000,
  1_800_000,
]

export const AttemptOutcomeCounter = Metric.counter(
  'patchplane.attempt.outcome',
  {
    description: 'Count of verification attempts by terminal outcome',
    incremental: true,
  },
)

export const AuthDeniedCounter = Metric.counter('patchplane.auth.denied', {
  description: 'Count of denied authorization or WebAuthn step-up checks',
  incremental: true,
})

export const McpGrantDeniedCounter = Metric.counter(
  'patchplane.mcp.grant_denied',
  {
    description: 'Count of denied MCP delegated config mutations',
    incremental: true,
  },
)

export const SandboxLeaksReconciledCounter = Metric.counter(
  'patchplane.sandbox.leaks_reconciled',
  {
    description: 'Count of leaked sandboxes reconciled and destroyed',
    incremental: true,
  },
)

export const QueueDeadLetteredCounter = Metric.counter(
  'patchplane.queue.dead_lettered',
  {
    description:
      'Count of dead-lettered queue items escalated to Decision Inbox',
    incremental: true,
  },
)

export const AttemptActiveDurationMs = Metric.histogram(
  'patchplane.attempt.active_ms',
  {
    description: 'Active execution time (ms) of verification attempts',
    boundaries: DURATION_MS_BOUNDARIES,
  },
)

export const WebAuthnStepUpDurationMs = Metric.histogram(
  'patchplane.webauthn.stepup_ms',
  {
    description:
      'Latency (ms) from step-up initiation to WebAuthn confirmation',
    boundaries: DURATION_MS_BOUNDARIES,
  },
)

export const HandoffTimeToReportMs = Metric.histogram(
  'patchplane.handoff.time_to_report_ms',
  {
    description: 'Time (ms) from PR intake to first published Patch Report',
    boundaries: DURATION_MS_BOUNDARIES,
  },
)

export const BudgetReservedCentsGauge = Metric.gauge(
  'patchplane.budget.reserved_cents',
  {
    description: 'Currently reserved budget in US cents across active attempts',
  },
)

export const ActiveSandboxesGauge = Metric.gauge(
  'patchplane.sandboxes.active',
  {
    description: 'Active cloud sandboxes tracked by the control plane',
  },
)

export const InboxSubscribersGauge = Metric.gauge(
  'patchplane.inbox.sse_subscribers',
  {
    description: 'Active OrganizationInboxEntity live SSE/WS subscribers',
  },
)

export const recordAttemptOutcome = (
  outcome: AttemptOutcome,
): Effect.Effect<void> =>
  AttemptOutcomeCounter.pipe(
    Metric.withAttributes({ outcome }),
    Metric.update(1),
  )

export const recordAuthDenied = (input: {
  readonly surface: InterfaceSurface
  readonly reason: string
}): Effect.Effect<void> =>
  AuthDeniedCounter.pipe(
    Metric.withAttributes({ surface: input.surface, reason: input.reason }),
    Metric.update(1),
  )

export const recordMcpGrantDenied = (reason: string): Effect.Effect<void> =>
  McpGrantDeniedCounter.pipe(
    Metric.withAttributes({ reason }),
    Metric.update(1),
  )

export const recordSandboxLeakReconciled = (
  provider: string,
): Effect.Effect<void> =>
  SandboxLeaksReconciledCounter.pipe(
    Metric.withAttributes({ provider }),
    Metric.update(1),
  )

export const recordQueueDeadLettered = (
  queueName: string,
): Effect.Effect<void> =>
  QueueDeadLetteredCounter.pipe(
    Metric.withAttributes({ queueName }),
    Metric.update(1),
  )
