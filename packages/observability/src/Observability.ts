import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fn from 'effect/Function'
import * as Logger from 'effect/Logger'
import * as Match from 'effect/Match'
import * as Metric from 'effect/Metric'
import * as Rec from 'effect/Record'
import * as References from 'effect/References'
import { scrubCauseToErrorTag } from './DefectReporter.ts'
import { sanitizeTelemetryRecord, sanitizeTelemetryValue } from './Redaction.ts'

const sanitizeOptionalAttributes = (
  attributes: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined =>
  Match.value(attributes).pipe(
    Match.when(Match.undefined, () => undefined),
    Match.orElse((record) => sanitizeTelemetryRecord(record)),
  )

/**
 * Wraps an Effect in a named OpenTelemetry span with deny-by-default redacted
 * attributes (ADR 0013: design spans for humans and LLMs will follow).
 */
export const withObservedSpan: {
  (
    name: string,
    attributes?: Readonly<Record<string, unknown>>,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: string,
    attributes?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<A, E, R>
} = Fn.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: string,
    attributes?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<A, E, R> =>
    Effect.withSpan(effect, name, {
      attributes: sanitizeOptionalAttributes(attributes),
    }),
)

/**
 * Wraps an Effect with a redacted OTel span and records elapsed duration into
 * the supplied Effect `Metric.Histogram` on BOTH success and failure.
 */
export const withTimedObservedSpan: {
  (
    name: string,
    histogram: Metric.Histogram<number>,
    attributes?: Readonly<Record<string, unknown>>,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: string,
    histogram: Metric.Histogram<number>,
    attributes?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<A, E, R>
} = Fn.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: string,
    histogram: Metric.Histogram<number>,
    attributes?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<A, E, R> =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAtMs) =>
      effect.pipe(
        Effect.ensuring(
          Effect.flatMap(Clock.currentTimeMillis, (endedAtMs) =>
            Metric.update(histogram, Math.max(0, endedAtMs - startedAtMs)),
          ),
        ),
      ),
    ).pipe(
      Effect.withSpan(name, {
        attributes: sanitizeOptionalAttributes(attributes),
      }),
    ),
)

/**
 * Structured JSON logger layer that runs every log message and annotation
 * through the normative Redaction Firewall before serialization. Core fields
 * (`timestamp`, `level`, `message`, `causeTag`) cannot be overwritten by
 * caller-supplied log annotations.
 */
const RESERVED_LOG_FIELDS: ReadonlySet<string> = new Set([
  'timestamp',
  'level',
  'message',
  'causeTag',
])

export const makeRedactedLogger = (
  sink: (entry: Readonly<Record<string, unknown>>) => void,
): Logger.Logger<unknown, void> =>
  Logger.make((options) => {
    const annotations: Record<string, unknown> = {}
    const currentAnnotations = options.fiber.getRef(
      References.CurrentLogAnnotations,
    )
    for (const [key, value] of Rec.toEntries(currentAnnotations)) {
      if (!RESERVED_LOG_FIELDS.has(key)) {
        annotations[key] = value
      }
    }
    const base: Record<string, unknown> = {
      ...annotations,
      timestamp: options.date.toISOString(),
      level: options.logLevel,
      message: sanitizeTelemetryValue(options.message),
    }
    if (options.cause.reasons.length > 0) {
      base.causeTag = scrubCauseToErrorTag(options.cause)
    }
    sink(sanitizeTelemetryRecord(base))
  })
