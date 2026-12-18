import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import { sanitizeTelemetryRecord } from './Redaction.ts'

const SAFE_ERROR_TAG_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/

export interface RecordedDefect {
  readonly operation: string
  readonly errorTag: string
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

/**
 * Normative S-20 / ADR 0012 / ADR 0013 defect scrubbing:
 * never emit raw provider exception causes or free-form exception messages;
 * scrub every defect strictly to a safe fixed error tag.
 */
export const scrubCauseToErrorTag = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause)
  if (
    typeof squashed === 'object' &&
    squashed !== null &&
    '_tag' in squashed &&
    typeof squashed._tag === 'string' &&
    SAFE_ERROR_TAG_PATTERN.test(squashed._tag)
  ) {
    return squashed._tag
  }
  if (squashed instanceof Error && SAFE_ERROR_TAG_PATTERN.test(squashed.name)) {
    return squashed.name
  }
  return 'UnknownDefect'
}

export const DefectReporterLive = Layer.succeed(
  DefectReporter,
  DefectReporter.of({
    report: Effect.fn('DefectReporter.report')(
      function* (operation, cause, attributes) {
        const errorTag = scrubCauseToErrorTag(cause)
        const sanitized = sanitizeTelemetryRecord({
          ...attributes,
          operation,
          errorTag,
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
      const errorTag = scrubCauseToErrorTag(cause)
      const entry: RecordedDefect = {
        operation,
        errorTag,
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

/**
 * Reports a scrubbed defect to `DefectReporter` when one is present in the
 * current runtime context, without adding a hard service requirement to pure
 * core workflows or queue handlers.
 */
export const reportDefectIfConfigured = (input: {
  readonly operation: string
  readonly cause: Cause.Cause<unknown>
  readonly attributes?: Readonly<Record<string, unknown>>
}): Effect.Effect<void> =>
  Effect.serviceOption(DefectReporter).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (reporter) =>
          reporter.report(input.operation, input.cause, input.attributes),
      }),
    ),
  )
