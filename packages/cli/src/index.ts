import { Command, Flag } from 'effect/cli'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import * as Terminal from 'effect/Terminal'
import { HealthCheckResponse } from '@patchplane/contracts/schemas'
import type { InterfaceSurface } from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'

export const CLI_SURFACE: InterfaceSurface = 'cli'
export const CLI_VERSION = '2.0.0-phase0'

const encodeHealthJson = Schema.encodeEffect(
  Schema.fromJsonString(HealthCheckResponse),
)

export const formatHealthSummary = Effect.fn('Cli.formatHealthSummary')(
  function* (health: HealthCheckResponse) {
    return yield* Effect.succeed(
      `${health.service}@${health.version}: ${health.status}`,
    ).pipe(
      withObservedSpan('Cli.formatHealthSummary.render', {
        surface: CLI_SURFACE,
      }),
    )
  },
)

/**
 * `patchplane status [--json]` subcommand built on `effect/cli` `Command`.
 *
 * @stability unstable
 */
export const statusCommand = Command.make(
  'status',
  {
    json: Flag.Boolean('json').pipe(
      Flag.withAlias('j'),
      Flag.withDefault(false),
      Flag.withDescription('Emit machine-readable JSON health output'),
    ),
  },
  Effect.fn('Cli.status')(function* ({ json }) {
    const terminal = yield* Terminal.Terminal
    const health: HealthCheckResponse = {
      status: 'ok',
      service: '@patchplane/cli',
      version: CLI_VERSION,
    }
    const line = yield* Match.value(json).pipe(
      Match.when(true, () => encodeHealthJson(health)),
      Match.when(false, () => formatHealthSummary(health)),
      Match.exhaustive,
    )
    yield* terminal.display(`${line}\n`).pipe(
      withObservedSpan('Cli.status.display', {
        surface: CLI_SURFACE,
        json,
      }),
    )
  }),
).pipe(Command.withDescription('Show Patchplane CLI status'))

/**
 * Root `patchplane` `effect/cli` `Command` tree.
 *
 * @stability unstable
 */
export const patchplaneCommand = Command.make('patchplane').pipe(
  Command.withDescription('Patchplane V2 agent-first PR verification CLI'),
  Command.withSubcommands([statusCommand]),
)

/**
 * Runs the `patchplane` `effect/cli` command against an explicit argv list.
 *
 * @stability unstable
 */
export const runPatchplaneCli = Command.runWith(patchplaneCommand, {
  version: CLI_VERSION,
})
