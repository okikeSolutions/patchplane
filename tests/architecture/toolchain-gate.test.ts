import { BunServices } from '@effect/platform-bun'
import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as Str from 'effect/String'
import { runEffectScenario } from '@patchplane/testing'
import { getRepoRoot } from './architecture-files.ts'

interface ProcessCheckResult {
  readonly status: number
  readonly output: string
}

const OxlintDiagnosticSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.String,
  severity: Schema.String,
  filename: Schema.String,
})

const OxlintJsonReportSchema = Schema.Struct({
  diagnostics: Schema.Array(OxlintDiagnosticSchema),
})

const decodeOxlintReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OxlintJsonReportSchema),
)

interface ToolchainGateResultsShape {
  readonly tsrsResult: ProcessCheckResult
  readonly oxlintStatus: number
  readonly oxlintDiagnostics: ReadonlyArray<typeof OxlintDiagnosticSchema.Type>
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
      oxlintRaw: runEffectTsgo([
        '--tsrs-lint=7.1.0-rc.3',
        'oxlint',
        '--type-aware',
        '--deny-warnings',
        '--format',
        'json',
        '--tsconfig',
        'tests/fixtures/tsconfig.json',
        '-c',
        'tests/fixtures/oxlint-fixture-config.json',
        'tests/fixtures/negative-lint.ts',
        'tests/fixtures/negative-unit-test.test.ts',
      ]),
    },
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.flatMap(({ tsrsResult, oxlintRaw }) =>
      decodeOxlintReport(oxlintRaw.output).pipe(
        Effect.map((parsed) => ({
          tsrsResult,
          oxlintStatus: oxlintRaw.status,
          oxlintDiagnostics: parsed.diagnostics,
        })),
      ),
    ),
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
      'Given a negative production fixture with floating promises, floating effects, unregistered async boundaries, ternaries, and switch statements, When type-aware Oxlint runs, Then every Patchplane and Effect rule rejects it at error severity',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const results = yield* given(
              'the negative production lint fixture evaluated by type-aware Oxlint',
              ToolchainGateResults,
            )

            const fileDiagnostics = yield* when(
              'Oxlint JSON diagnostics for tests/fixtures/negative-lint.ts are filtered',
              Effect.succeed(
                Arr.filter(results.oxlintDiagnostics, (d) =>
                  Str.endsWith('tests/fixtures/negative-lint.ts')(d.filename),
                ),
              ),
            )

            yield* then(
              'every Patchplane and Effect rule fires at error severity on negative-lint.ts',
              Effect.sync(() => {
                expect(results.oxlintStatus).not.toBe(0)
                const errorCodes = Arr.map(
                  Arr.filter(fileDiagnostics, (d) => d.severity === 'error'),
                  (d) => d.code,
                )
                expect(
                  Arr.some(errorCodes, (code) =>
                    Str.includes('no-floating-promises')(code),
                  ),
                ).toBe(true)
                expect(errorCodes).toContain('effecttsgo(floating-effect)')
                expect(errorCodes).toContain('patchplane(no-raw-effect-run)')
                expect(errorCodes).toContain(
                  'patchplane(no-unregistered-promise-boundary)',
                )
                expect(errorCodes).toContain(
                  'patchplane(no-detached-effect-fork)',
                )
                expect(errorCodes).toContain(
                  'patchplane(no-throw-in-effect-sync)',
                )
                expect(errorCodes).toContain(
                  'patchplane(no-until-executed-verification-queue)',
                )
                expect(errorCodes).toContain('patchplane-effect(no-ternary)')
                expect(errorCodes).toContain('patchplane-effect(prefer-match)')
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a negative test fixture containing a unit test, a fake-renamed Given-When-Then title without structured steps, a UI text assertion, and bun:test, When type-aware Oxlint runs, Then patchplane-tests rules reject all four violations at error severity',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const results = yield* given(
              'the negative test-standard fixture evaluated by type-aware Oxlint',
              ToolchainGateResults,
            )

            const fileDiagnostics = yield* when(
              'Oxlint JSON diagnostics for tests/fixtures/negative-unit-test.test.ts are filtered',
              Effect.succeed(
                Arr.filter(results.oxlintDiagnostics, (d) =>
                  Str.endsWith('tests/fixtures/negative-unit-test.test.ts')(
                    d.filename,
                  ),
                ),
              ),
            )

            yield* then(
              'all four patchplane-tests rules fire at error severity on negative-unit-test.test.ts',
              Effect.sync(() => {
                expect(results.oxlintStatus).not.toBe(0)
                const errorDiags = Arr.filter(
                  fileDiagnostics,
                  (d) => d.severity === 'error',
                )
                const errorCodes = Arr.map(errorDiags, (d) => d.code)
                const errorMessages = Arr.map(errorDiags, (d) => d.message)
                expect(errorCodes).toContain(
                  'patchplane-tests(only-property-or-scenario)',
                )
                expect(
                  Arr.some(errorMessages, (m) =>
                    Str.includes('Example-based unit tests are banned')(m),
                  ),
                ).toBe(true)
                expect(
                  Arr.some(errorMessages, (m) =>
                    Str.includes('Scenario tests must execute structured')(m),
                  ),
                ).toBe(true)
                expect(errorCodes).toContain(
                  'patchplane-tests(no-ui-text-assertions)',
                )
                expect(errorCodes).toContain('patchplane-tests(no-bun-test)')
              }),
            )
          }),
        ),
    )
  })
})
