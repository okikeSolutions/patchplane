import { BunServices } from '@effect/platform-bun'
import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import { runEffectScenario } from '@patchplane/testing'
import { getRepoRoot } from './architecture-files.ts'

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

describe('Phase 0 Effect LSP + tsrs + Oxlint Toolchain Gate Scenarios', () => {
  layer(BunServices.layer)((it) => {
    it.effect(
      'Given a negative fixture containing a discarded Effect, When tsrs@7.1.0-rc.3 typechecks it via effect-tsgo, Then typechecking exits non-zero with TS377001',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const tsconfigPath = yield* given(
              'the negative floating-Effect tsconfig fixture',
              Effect.succeed('tests/fixtures/tsconfig.json'),
            )

            const result = yield* when(
              'effect-tsgo runs tsrs@7.1.0-rc.3 --noEmit against the fixture',
              runEffectTsgo([
                'tsrs@7.1.0-rc.3',
                '--noEmit',
                '-p',
                tsconfigPath,
              ]),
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
            const fixture = yield* given(
              'the negative production lint fixture and fixture Oxlint config',
              Effect.succeed({
                tsconfig: 'tests/fixtures/tsconfig.json',
                oxlintConfig: 'tests/fixtures/oxlint-fixture-config.json',
                target: 'tests/fixtures/negative-lint.ts',
              }),
            )

            const result = yield* when(
              'effect-tsgo runs type-aware Oxlint against the negative production fixture',
              runEffectTsgo([
                '--tsrs-lint=7.1.0-rc.3',
                'oxlint',
                '--type-aware',
                '--tsconfig',
                fixture.tsconfig,
                '-c',
                fixture.oxlintConfig,
                fixture.target,
              ]),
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
            const fixture = yield* given(
              'the negative test-standard fixture file',
              Effect.succeed({
                tsconfig: 'tests/fixtures/tsconfig.json',
                oxlintConfig: 'tests/fixtures/oxlint-fixture-config.json',
                target: 'tests/fixtures/negative-unit-test.test.ts',
              }),
            )

            const result = yield* when(
              'effect-tsgo runs type-aware Oxlint against the banned unit test fixture',
              runEffectTsgo([
                '--tsrs-lint=7.1.0-rc.3',
                'oxlint',
                '--type-aware',
                '--tsconfig',
                fixture.tsconfig,
                '-c',
                fixture.oxlintConfig,
                fixture.target,
              ]),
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
