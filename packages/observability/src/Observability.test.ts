import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Metric from 'effect/Metric'
import * as Schema from 'effect/Schema'
import { runEffectScenario } from '@patchplane/testing'
import { DefectReporter, makeInMemoryDefectReporter } from './DefectReporter.ts'
import {
  AttemptActiveDurationMs,
  AttemptOutcomeCounter,
  recordAttemptOutcome,
} from './Metrics.ts'
import {
  makeRedactedLogger,
  withObservedSpan,
  withTimedObservedSpan,
} from './Observability.ts'
import {
  REDACTED_PLACEHOLDER,
  scanSerializedTelemetryForSecrets,
} from './Redaction.ts'

const encodeUnknownJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

describe('Phase 0 Observability Behavior Scenarios (ADR 0013)', () => {
  it.effect(
    'Given an instrumented control-plane operation with a redacted logger and defect reporter, When it records attempt outcomes, logs annotated secrets, reports a credential-bearing defect, and runs timed spans, Then metrics are updated and zero raw secrets escape into logs or defect reports',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const harness = yield* given(
            'a redacted JSON logger sink and an in-memory DefectReporter',
            Effect.gen(function* () {
              const logged: Array<Readonly<Record<string, unknown>>> = []
              const loggerLayer = Logger.layer([
                makeRedactedLogger((entry) => {
                  logged.push(entry)
                }),
              ])
              const defects = yield* makeInMemoryDefectReporter
              return { logged, loggerLayer, defects }
            }),
          )

          const outcome = yield* when(
            'a verification command records outcomes, reports a secret-bearing defect, logs annotated metadata, and completes inside nested timed spans',
            Layer.mergeAll(harness.loggerLayer, harness.defects.layer).pipe(
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  yield* recordAttemptOutcome('passed')
                  yield* recordAttemptOutcome('tampered')

                  const reporter = yield* DefectReporter
                  yield* reporter.report(
                    'Sandbox.execute',
                    Cause.die(
                      'Provider error with Bearer super_secret_token_999999999',
                    ),
                    {
                      'mcp.session.id': 'session-secret-xyz',
                      attemptId: 'att-1',
                    },
                  )

                  yield* Effect.logInfo('Verification finished').pipe(
                    Effect.annotateLogs({
                      attemptId: 'att-1',
                      authorization: 'Bearer another_secret_token_123456',
                      'mcp.session.id': 'session-secret-xyz',
                    }),
                  )

                  return yield* Effect.succeed('ok').pipe(
                    withTimedObservedSpan(
                      'Verifier.execute',
                      AttemptActiveDurationMs,
                      {
                        attemptId: 'att-1',
                        authorization: 'Bearer span_secret_123456',
                      },
                    ),
                    withObservedSpan('ChangeRequest.command', {
                      surface: 'mcp',
                    }),
                  )
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'domain metrics capture the attempt outcomes and the operation succeeds',
            Effect.gen(function* () {
              expect(outcome).toBe('ok')
              const snapshot = yield* Metric.snapshot
              const hasOutcomeMetric = Arr.some(
                snapshot,
                (entry) => entry.id === AttemptOutcomeCounter.id,
              )
              expect(hasOutcomeMetric).toBe(true)
            }),
          )

          yield* then(
            'recorded defects and structured logs redact all credentials and pass the CI secret scanner',
            Effect.gen(function* () {
              const recordedDefects = yield* harness.defects.read
              expect(recordedDefects.length).toBe(1)
              expect(recordedDefects[0]?.message).toBe(REDACTED_PLACEHOLDER)
              expect(recordedDefects[0]?.attributes['mcp.session.id']).toBe(
                REDACTED_PLACEHOLDER,
              )

              const serializedDefects =
                yield* encodeUnknownJson(recordedDefects)
              yield* scanSerializedTelemetryForSecrets(
                serializedDefects,
                'defect-reporter',
              )

              expect(harness.logged.length).toBeGreaterThan(0)
              const serializedLogs = yield* encodeUnknownJson(harness.logged)
              yield* scanSerializedTelemetryForSecrets(
                serializedLogs,
                'structured-logs',
              )
            }),
          )
        }),
      ),
  )
})
