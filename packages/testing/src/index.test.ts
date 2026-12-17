import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { runEffectScenario, ScenarioStepError } from './index.ts'

const isScenarioStepError = Schema.is(ScenarioStepError)

describe('@patchplane/testing Given-When-Then Scenario Harness', () => {
  it.effect(
    'Given a scenario that attempts when() before given(), When runEffectScenario executes it, Then execution dies with a ScenarioStepError identifying the WHEN ordering violation',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const invalidScenario = yield* given(
            'a malformed scenario callback that skips given() and calls when() first',
            Effect.succeed(
              runEffectScenario((steps) =>
                steps.when('act without setup', Effect.void),
              ),
            ),
          )

          const exit = yield* when(
            'the malformed scenario is executed',
            Effect.exit(invalidScenario),
          )

          yield* then(
            'it fails with ScenarioStepError in phase WHEN',
            Effect.sync(() => {
              expect(Exit.isFailure(exit)).toBe(true)
              if (Exit.isFailure(exit)) {
                const squashed = Cause.squash(exit.cause)
                expect(isScenarioStepError(squashed)).toBe(true)
                if (isScenarioStepError(squashed)) {
                  expect(squashed.phase).toBe('WHEN')
                }
              }
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given a scenario that omits then(), When runEffectScenario finishes the callback, Then execution dies with a ScenarioStepError enforcing completeness',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const incompleteScenario = yield* given(
            'a scenario callback that runs given() and when() without any then()',
            Effect.succeed(
              runEffectScenario((steps) =>
                Effect.gen(function* () {
                  yield* steps.given('setup', Effect.succeed(1))
                  yield* steps.when('act', Effect.succeed(2))
                }),
              ),
            ),
          )

          const exit = yield* when(
            'the incomplete scenario is executed',
            Effect.exit(incompleteScenario),
          )

          yield* then(
            'it fails with ScenarioStepError reporting missing then() step',
            Effect.sync(() => {
              expect(Exit.isFailure(exit)).toBe(true)
              if (Exit.isFailure(exit)) {
                const squashed = Cause.squash(exit.cause)
                expect(isScenarioStepError(squashed)).toBe(true)
                if (isScenarioStepError(squashed)) {
                  expect(squashed.phase).toBe('THEN')
                  expect(squashed.detail).toContain('then=0')
                }
              }
            }),
          )
        }),
      ),
  )
})
