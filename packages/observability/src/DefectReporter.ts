import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Ref from 'effect/Ref'
import {
  sanitizeTelemetryRecord,
  sanitizeTelemetryString,
} from './Redaction.ts'

export interface RecordedDefect {
  readonly operation: string
  readonly errorTag: string
  readonly message: string
  readonly attributes: Readonly<Record<string, unknown>>
}

export class DefectReporter extends Context.Service<
  DefectReporter,
  {
    readonly report: (
      operation: string,
      cause: Cause.Cause<unknown>,
      attributes?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<void>
  }
>()('@patchplane/observability/DefectReporter') {}

const extractDefectSummary = (
  cause: Cause.Cause<unknown>,
): { readonly errorTag: string; readonly message: string } => {
  const squashed = Cause.squash(cause)
  if (
    typeof squashed === 'object' &&
    squashed !== null &&
    '_tag' in squashed &&
    typeof squashed._tag === 'string'
  ) {
    let rawMsg = squashed._tag
    if ('message' in squashed && typeof squashed.message === 'string') {
      rawMsg = squashed.message
    }
    return {
      errorTag: sanitizeTelemetryString(squashed._tag),
      message: sanitizeTelemetryString(rawMsg),
    }
  }
  if (squashed instanceof Error) {
    return {
      errorTag: sanitizeTelemetryString(squashed.name),
      message: sanitizeTelemetryString(squashed.message),
    }
  }
  return {
    errorTag: 'UnknownDefect',
    message: sanitizeTelemetryString(String(squashed)),
  }
}

export const DefectReporterLive = Layer.succeed(
  DefectReporter,
  DefectReporter.of({
    report: Effect.fn('DefectReporter.report')(
      function* (operation, cause, attributes) {
        const summary = extractDefectSummary(cause)
        const sanitized = sanitizeTelemetryRecord({
          operation,
          errorTag: summary.errorTag,
          message: summary.message,
          ...attributes,
        })
        yield* Effect.logError('Unhandled Patchplane defect', sanitized)
      },
    ),
  }),
)

export const makeInMemoryDefectReporter = Effect.gen(function* () {
  const ref = yield* Ref.make<ReadonlyArray<RecordedDefect>>([])
  const service = DefectReporter.of({
    report: (operation, cause, attributes) => {
      const summary = extractDefectSummary(cause)
      const entry: RecordedDefect = {
        operation,
        errorTag: summary.errorTag,
        message: summary.message,
        attributes: sanitizeTelemetryRecord(attributes ?? {}),
      }
      return Ref.update(ref, (current) => [...current, entry])
    },
  })
  return {
    layer: Layer.succeed(DefectReporter, service),
    read: Ref.get(ref),
  } as const
})
