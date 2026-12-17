import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import { CliOutput } from 'effect/cli'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { ChildProcessSpawner } from 'effect/process'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as Stdio from 'effect/Stdio'
import * as Str from 'effect/String'
import * as Terminal from 'effect/Terminal'
import { HealthCheckResponse } from '@patchplane/contracts/schemas'
import { runEffectScenario } from '@patchplane/testing'
import { CLI_VERSION, formatHealthSummary, runPatchplaneCli } from './index.ts'

const decodeHealthJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(HealthCheckResponse),
)

const SafeToken = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9._/-]{1,24}$/),
)

const makeCliTestHarness = Effect.gen(function* () {
  const outputRef = yield* Ref.make<ReadonlyArray<string>>([])
  const eventsRef = yield* Ref.make<ReadonlyArray<CliOutput.Presenter.Event>>(
    [],
  )
  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die('unused'),
    readInput: Effect.die('unused'),
    readLine: Effect.die('unused'),
    display: (text) => Ref.update(outputRef, (lines) => [...lines, text]),
  })
  const presenter: CliOutput.Presenter = {
    present: (event) => Ref.update(eventsRef, (events) => [...events, event]),
  }
  const layer = Layer.mergeAll(
    FileSystem.layerNoop({}),
    Path.layer,
    Stdio.layerTest({}),
    Layer.succeed(Terminal.Terminal, terminal),
    Layer.succeed(CliOutput.Presenter, presenter),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die('unused')),
    ),
  )
  return {
    layer,
    readOutput: Ref.get(outputRef).pipe(
      Effect.map((chunks) => Arr.join(chunks, '')),
    ),
    readEvents: Ref.get(eventsRef),
  } as const
})

const runWithCliLayer = <A, E, R>(
  layer: Layer.Layer<R>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E> =>
  layer.pipe(
    Layer.build,
    Effect.flatMap((services) => Effect.provide(effect, services)),
    Effect.scoped,
  )

describe('Phase 0 Patchplane CLI (effect/cli Command) Properties & Scenarios', () => {
  it.effect.prop(
    'formatHealthSummary formats every valid service and version as service@version: ok',
    {
      service: SafeToken,
      version: SafeToken,
    },
    ({ service, version }) =>
      Effect.gen(function* () {
        const rendered = yield* formatHealthSummary({
          status: 'ok',
          service,
          version,
        })
        expect(rendered).toBe(`${service}@${version}: ok`)
      }),
  )

  it.effect(
    'Given the patchplane effect/cli root command wired to an in-memory Terminal, When status runs in default text mode and --json mode, Then text mode emits the formatted summary and --json emits a valid HealthCheckResponse JSON payload',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const textHarness = yield* given(
            'a clean CLI test harness for text-mode invocation',
            makeCliTestHarness,
          )
          const jsonHarness = yield* given(
            'a clean CLI test harness for --json invocation',
            makeCliTestHarness,
          )

          yield* when(
            'patchplane status runs in default text mode',
            runWithCliLayer(textHarness.layer, runPatchplaneCli(['status'])),
          )
          yield* when(
            'patchplane status runs with --json',
            runWithCliLayer(
              jsonHarness.layer,
              runPatchplaneCli(['status', '--json']),
            ),
          )

          yield* then(
            'default mode outputs the formatted CLI summary and --json decodes strictly as HealthCheckResponse',
            Effect.gen(function* () {
              const textOut = yield* textHarness.readOutput
              expect(Str.trim(textOut)).toBe(
                `@patchplane/cli@${CLI_VERSION}: ok`,
              )

              const jsonOut = yield* jsonHarness.readOutput
              const decoded = yield* decodeHealthJson(Str.trim(jsonOut))
              expect(decoded).toEqual({
                status: 'ok',
                service: '@patchplane/cli',
                version: CLI_VERSION,
              })
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given the patchplane effect/cli root command, When invoked with --help and --version, Then CliOutput.Presenter receives structured Help and Version events matching the command tree',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const harness = yield* given(
            'a clean CLI test harness capturing structured CliOutput.Presenter events',
            makeCliTestHarness,
          )

          yield* when(
            'patchplane --help and patchplane --version execute through effect/cli Command.runWith',
            runWithCliLayer(
              harness.layer,
              runPatchplaneCli(['--help']).pipe(
                Effect.andThen(runPatchplaneCli(['--version'])),
              ),
            ),
          )

          yield* then(
            'structured Help and Version events are emitted with the status subcommand and CLI version',
            Effect.gen(function* () {
              const events = yield* harness.readEvents
              expect(events.length).toBe(2)

              const helpEvent = events[0]
              expect(helpEvent?._tag).toBe('Help')
              if (helpEvent?._tag === 'Help') {
                expect(helpEvent.helpDoc.usage).toContain('patchplane')
                const subcommandNames = Arr.flatMap(
                  helpEvent.helpDoc.subcommands ?? [],
                  (group) => Arr.map(group.commands, (cmd) => cmd.name),
                )
                expect(subcommandNames).toContain('status')
              }

              const versionEvent = events[1]
              expect(versionEvent?._tag).toBe('Version')
              if (versionEvent?._tag === 'Version') {
                expect(versionEvent.name).toBe('patchplane')
                expect(versionEvent.version).toBe(CLI_VERSION)
              }
            }),
          )
        }),
      ),
  )
})
