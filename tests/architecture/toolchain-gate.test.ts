import { BunServices } from '@effect/platform-bun'
import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import { runEffectScenario } from '@patchplane/testing'
import { getRepoRoot } from './architecture-files.ts'

interface ProcessCheckResult {
  readonly status: number
  readonly output: string
}

interface ToolchainGateResultsShape {
  readonly tsrsResult: ProcessCheckResult
  readonly oxlintResult: ProcessCheckResult
}

class ToolchainGateResults extends Context.Service<
  ToolchainGateResults,
  ToolchainGateResultsShape
>()(
  'patchplane-monorepo/tests/architecture/toolchain-gate.test/ToolchainGateResults',
) {}

const runEffectTsgo = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* getRepoRoot
    const bin = path.resolve(root, 'node_modules/.bin/effect-tsgo')
    const command = ChildProcess.make(bin, args, { cwd: root })

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(command)
        const [outputChunks, exitCode] = yield* Effect.all(
          [
            handle.all.pipe(Stream.decodeText(), Stream.runCollect),
            handle.exitCode,
          ],
          { concurrency: 'unbounded' },
        )
        return {
          status: Number(exitCode),
          output: Arr.join(outputChunks, ''),
        }
      }),
    )
  })

const ToolchainGateResultsLayer = Layer.effect(
  ToolchainGateResults,
  Effect.all(
    {
      tsrsResult: runEffectTsgo([
        'tsrs@7.1.0-rc.3',
        '--noEmit',
        '-p',
        'tests/fixtures/tsconfig.json',
      ]),
      oxlintResult: runEffectTsgo([
        '--tsrs-lint=7.1.0-rc.3',
        'oxlint',
        '--type-aware',
        '--tsconfig',
        'tests/fixtures/tsconfig.json',
        '-c',
        'tests/fixtures/oxlint-fixture-config.json',
        'tests/fixtures/negative-lint.ts',
        'tests/fixtures/negative-unit-test.test.ts',
      ]),
    },
    { concurrency: 'unbounded' },
  ),
).pipe(Layer.provide(BunServices.layer))

describe('Phase 0 Effect LSP + tsrs + Oxlint Toolchain Gate Scenarios', () => {
  layer(ToolchainGateResultsLayer)((it) => {
    it.effect(
      'Given a negative fixture containing a discarded Effect, When tsrs@7.1.0-rc.3 typechecks it via effect-tsgo, Then typechecking exits non-zero with TS377001',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const results = yield* given(
              'the negative floating-Effect tsconfig fixture run via effect-tsgo',
              ToolchainGateResults,
            )

            const result = yield* when(
              'tsrs@7.1.0-rc.3 typecheck output is inspected',
              Effect.succeed(results.tsrsResult),
            )

            yield* then(
              'typechecking fails with Effect LSP diagnostic TS377001',
              Effect.sync(() => {
                expect(result.status).not.toBe(0)
                expect(result.output).toContain('TS377001')
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a negative production fixture with floating promises, floating effects, unregistered async boundaries, ternaries, and switch statements, When type-aware Oxlint runs, Then every Patchplane and Effect rule rejects it',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const results = yield* given(
              'the negative production lint fixture evaluated by type-aware Oxlint',
              ToolchainGateResults,
            )

            const result = yield* when(
              'Oxlint diagnostics for negative-lint.ts are inspected',
              Effect.succeed(results.oxlintResult),
            )

            yield* then(
              'Oxlint exits non-zero and reports floating promises, floating effects, unregistered boundaries, ternaries, and switch',
              Effect.sync(() => {
                expect(result.status).not.toBe(0)
                expect(result.output).toContain('no-floating-promises')
                expect(result.output).toContain('effecttsgo(floating-effect)')
                expect(result.output).toContain('patchplane(no-raw-effect-run)')
                expect(result.output).toContain(
                  'patchplane(no-unregistered-promise-boundary)',
                )
                expect(result.output).toContain(
                  'patchplane(no-detached-effect-fork)',
                )
                expect(result.output).toContain(
                  'patchplane(no-throw-in-effect-sync)',
                )
                expect(result.output).toContain(
                  'patchplane(no-until-executed-verification-queue)',
                )
                expect(result.output).toContain('patchplane-effect(no-ternary)')
                expect(result.output).toContain(
                  'patchplane-effect(prefer-match)',
                )
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a negative test fixture containing a unit test, a fake-renamed Given-When-Then title without structured steps, a UI text assertion, and bun:test, When type-aware Oxlint runs, Then patchplane-tests rules reject all four violations',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const results = yield* given(
              'the negative test-standard fixture evaluated by type-aware Oxlint',
              ToolchainGateResults,
            )

            const result = yield* when(
              'Oxlint diagnostics for negative-unit-test.test.ts are inspected',
              Effect.succeed(results.oxlintResult),
            )

            yield* then(
              'Oxlint rejects the unit test, fake GWT title without steps, UI text assertion, and bun:test import',
              Effect.sync(() => {
                expect(result.status).not.toBe(0)
                expect(result.output).toContain(
                  'patchplane-tests(only-property-or-scenario)',
                )
                expect(result.output).toContain(
                  'Example-based unit tests are banned',
                )
                expect(result.output).toContain(
                  'Scenario tests must execute structured',
                )
                expect(result.output).toContain(
                  'patchplane-tests(no-ui-text-assertions)',
                )
                expect(result.output).toContain('patchplane-tests(no-bun-test)')
              }),
            )
          }),
        ),
    )
  })
})
