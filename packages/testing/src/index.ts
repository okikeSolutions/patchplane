import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Predicate from 'effect/Predicate'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'

export const GWT_TITLE_PATTERN = /\bgiven\b[\s\S]*\bwhen\b[\s\S]*\bthen\b/i

export const ScenarioPhase = Schema.Literals(['GIVEN', 'WHEN', 'THEN'])
export type ScenarioPhase = typeof ScenarioPhase.Type

export class ScenarioStepError extends Schema.TaggedError<
  ScenarioStepError,
  { readonly brand: unique symbol }
>()('ScenarioStepError', {
  phase: ScenarioPhase,
  label: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {
  override get message(): string {
    return `[${this.phase} ${this.label}] ${this.detail}`
  }
}

export interface EffectScenarioSteps {
  readonly given: <T, E = never, R = never>(
    label: string,
    arrange: Effect.Effect<T, E, R>,
  ) => Effect.Effect<T, never, R>
  readonly when: <T, E = never, R = never>(
    label: string,
    act: Effect.Effect<T, E, R>,
  ) => Effect.Effect<T, never, R>
  readonly then: <E = never, R = never>(
    label: string,
    assert: Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, never, R>
}

interface PhaseCounts {
  readonly givenCount: number
  readonly whenCount: number
  readonly thenCount: number
}

const formatFailureDetail = (error: unknown): string =>
  Match.value(error).pipe(
    Match.when(Predicate.isError, (err) => err.message),
    Match.orElse((u) => String(u)),
  )

const runStep = <T, SE, SR>(
  phase: ScenarioPhase,
  label: string,
  program: Effect.Effect<T, SE, SR>,
): Effect.Effect<T, never, SR> =>
  program.pipe(
    Effect.catchCause((cause) => {
      const squashed = Cause.squash(cause)
      return Effect.die(
        ScenarioStepError.make({
          phase,
          label,
          detail: formatFailureDetail(squashed),
          cause: squashed,
        }),
      )
    }),
  )

/**
 * Pure Effect Given-When-Then behavior scenario runner (ported from `repos/arbeo`).
 * Enforces real ordered execution (`given` -> `when` -> `then`) at runtime so
 * scenarios cannot be faked by merely renaming a test title, and annotates any
 * failing assertion or defect with its exact `[PHASE label]` context.
 */
export const runEffectScenario = <E, R>(
  fn: (steps: EffectScenarioSteps) => Effect.Effect<void, E, R>,
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const countsRef = yield* Ref.make<PhaseCounts>({
      givenCount: 0,
      whenCount: 0,
      thenCount: 0,
    })

    const steps: EffectScenarioSteps = {
      given: (label, arrange) =>
        Ref.update(countsRef, (c) => ({
          ...c,
          givenCount: c.givenCount + 1,
        })).pipe(Effect.andThen(runStep('GIVEN', label, arrange))),
      when: (label, act) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(countsRef)
          if (current.givenCount === 0) {
            return yield* Effect.die(
              ScenarioStepError.make({
                phase: 'WHEN',
                label,
                detail:
                  'Scenario must execute at least one given(...) step before when(...)',
              }),
            )
          }
          yield* Ref.set(countsRef, {
            ...current,
            whenCount: current.whenCount + 1,
          })
          return yield* runStep('WHEN', label, act)
        }),
      // Passed into scenario callbacks only, never returned as a Promise thenable.
      // oxlint-disable-next-line unicorn/no-thenable
      then: (label, assert) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(countsRef)
          if (current.whenCount === 0) {
            return yield* Effect.die(
              ScenarioStepError.make({
                phase: 'THEN',
                label,
                detail:
                  'Scenario must execute at least one when(...) step before then(...)',
              }),
            )
          }
          yield* Ref.set(countsRef, {
            ...current,
            thenCount: current.thenCount + 1,
          })
          return yield* runStep('THEN', label, assert).pipe(Effect.asVoid)
        }),
    }

    yield* fn(steps)

    const finalCounts = yield* Ref.get(countsRef)
    if (
      finalCounts.givenCount === 0 ||
      finalCounts.whenCount === 0 ||
      finalCounts.thenCount === 0
    ) {
      return yield* Effect.die(
        ScenarioStepError.make({
          phase: 'THEN',
          label: 'scenario completeness',
          detail: `Scenario must execute given(), when(), and then() steps (ran given=${finalCounts.givenCount}, when=${finalCounts.whenCount}, then=${finalCounts.thenCount})`,
        }),
      )
    }
    return undefined
  })
