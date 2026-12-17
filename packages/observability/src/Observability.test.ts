import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Metric from 'effect/Metric'
import * as Schema from 'effect/Schema'
import * as Tracer from 'effect/Tracer'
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

const makeCapturingTracerLayer = (capturedSpans: Array<Tracer.Span>) =>
  Layer.succeed(
    Tracer.Tracer,
    Tracer.make({
      span: (options) => {
        const span = Tracer.nativeTracer.span(options)
        capturedSpans.push(span)
        return span
      },
    }),
  )

const snapshotCapturedSpans = (
  spans: ReadonlyArray<Tracer.Span>,
): ReadonlyArray<{
  readonly name: string
  readonly attributes: Readonly<Record<string, unknown>>
}> =>
  Arr.map(spans, (span) => {
    const attrs: Record<string, unknown> = {}
    for (const [k, v] of span.attributes.entries()) {
      attrs[k] = v
    }
    return { name: span.name, attributes: attrs }
  })

describe('Phase 0 Observability Behavior Scenarios (ADR 0013)', () => {
  it.effect(
    'Given an instrumented control-plane operation with a capturing tracer, redacted logger, and defect reporter, When it records attempt outcomes, logs annotated secrets, reports a credential-bearing defect, and runs succeeding and failing timed spans, Then metrics and spans are captured and zero raw secrets escape into spans, logs, or defect reports',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const harness = yield* given(
            'a capturing OTel tracer, redacted JSON logger sink, and in-memory DefectReporter',
            Effect.gen(function* () {
              const logged: Array<Readonly<Record<string, unknown>>> = []
              const capturedSpans: Array<Tracer.Span> = []
              const loggerLayer = Logger.layer([
                makeRedactedLogger((entry) => {
                  logged.push(entry)
                }),
              ])
              const tracerLayer = makeCapturingTracerLayer(capturedSpans)
              const defects = yield* makeInMemoryDefectReporter
              return {
                logged,
                capturedSpans,
                loggerLayer,
                tracerLayer,
                defects,
              }
            }),
          )

          const outcome = yield* when(
            'a verification command records outcomes, reports a secret-bearing defect, logs annotated metadata, and runs succeeding and failing timed spans',
            Layer.mergeAll(
              harness.loggerLayer,
              harness.tracerLayer,
              harness.defects.layer,
            ).pipe(
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  yield* recordAttemptOutcome('passed')
                  yield* recordAttemptOutcome('tampered')

                  const reporter = yield* DefectReporter
                  yield* reporter.report(
                    'Sandbox.execute',
                    Cause.die(
                      new Error(
                        'Provider error with Cookie: wos_session=secret_cookie_999 and Bearer super_secret_token_999999999',
                      ),
                    ),
                    {
                      'mcp.session.id': 'session-secret-xyz',
                      attemptId: 'att-1',
                    },
                  )

                  yield* Effect.logInfo('Verification finished').pipe(
                    Effect.annotateLogs({
                      level: 'FORGED_LEVEL',
                      timestamp: 'FORGED_TIME',
                      causeTag: 'FORGED_CAUSE',
                      attemptId: 'att-1',
                      authorization: 'Bearer another_secret_token_123456',
                      'mcp.session.id': 'session-secret-xyz',
                    }),
                  )

                  const failedExit = yield* Effect.exit(
                    Effect.fail('simulated_timeout').pipe(
                      withTimedObservedSpan(
                        'Verifier.execute.failed',
                        AttemptActiveDurationMs,
                        {
                          attemptId: 'att-fail',
                          'mcp.session.id': 'session-span-secret-999',
                        },
                      ),
                    ),
                  )

                  const okVal = yield* Effect.succeed('ok').pipe(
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

                  return { okVal, failedExit }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'domain metrics capture attempt outcomes and histogram duration samples for both succeeding and failing timed spans',
            Effect.gen(function* () {
              expect(outcome.okVal).toBe('ok')
              expect(Exit.isFailure(outcome.failedExit)).toBe(true)

              const snapshot = yield* Metric.snapshot
              const hasOutcomeMetric = Arr.some(
                snapshot,
                (entry) => entry.id === AttemptOutcomeCounter.id,
              )
              expect(hasOutcomeMetric).toBe(true)

              const durationMetric = Arr.findFirst(
                snapshot,
                (entry) => entry.id === AttemptActiveDurationMs.id,
              )
              expect(durationMetric._tag).toBe('Some')
              if (
                durationMetric._tag === 'Some' &&
                durationMetric.value.type === 'Histogram'
              ) {
                expect(durationMetric.value.state.count).toBeGreaterThanOrEqual(
                  2,
                )
              }
            }),
          )

          yield* then(
            'emitted OTel spans, recorded defects, and structured logs redact all credentials, preserve core log fields, and pass the CI secret scanner',
            Effect.gen(function* () {
              const recordedSpans = snapshotCapturedSpans(harness.capturedSpans)
              expect(recordedSpans.length).toBeGreaterThanOrEqual(3)
              const verifierSpan = Arr.findFirst(
                recordedSpans,
                (s) => s.name === 'Verifier.execute',
              )
              expect(verifierSpan._tag).toBe('Some')
              if (verifierSpan._tag === 'Some') {
                expect(verifierSpan.value.attributes.authorization).toBe(
                  REDACTED_PLACEHOLDER,
                )
              }
              const serializedSpans = yield* encodeUnknownJson(recordedSpans)
              expect(serializedSpans).not.toContain('span_secret_123456')
              expect(serializedSpans).not.toContain('session-span-secret-999')
              yield* scanSerializedTelemetryForSecrets(
                serializedSpans,
                'otel-spans',
              )

              const recordedDefects = yield* harness.defects.read
              expect(recordedDefects.length).toBe(1)
              expect(recordedDefects[0]?.errorTag).toBe('Error')
              expect(recordedDefects[0]?.attributes['mcp.session.id']).toBe(
                REDACTED_PLACEHOLDER,
              )

              const serializedDefects =
                yield* encodeUnknownJson(recordedDefects)
              expect(serializedDefects).not.toContain('secret_cookie_999')
              expect(serializedDefects).not.toContain(
                'super_secret_token_999999999',
              )
              yield* scanSerializedTelemetryForSecrets(
                serializedDefects,
                'defect-reporter',
              )

              expect(harness.logged.length).toBeGreaterThan(0)
              const firstLog = harness.logged[0]
              expect(firstLog?.level).not.toBe('FORGED_LEVEL')
              expect(firstLog?.timestamp).not.toBe('FORGED_TIME')
              expect(firstLog?.causeTag).toBeUndefined()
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
