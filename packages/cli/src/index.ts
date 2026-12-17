import type { HealthCheckResponse } from '@patchplane/contracts'
import type { InterfaceSurface } from '@patchplane/domain'
import { withObservedSpan } from '@patchplane/observability'
import * as Effect from 'effect/Effect'

export const CLI_SURFACE: InterfaceSurface = 'cli'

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
