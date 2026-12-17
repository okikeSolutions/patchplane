import type { HealthCheckResponse } from '@patchplane/contracts'
import { describeCommandRef } from '@patchplane/core'
import type { ChangeRequestCommandRef } from '@patchplane/contracts'
import type { OrganizationId } from '@patchplane/domain'
import { AnalyticsService, withObservedSpan } from '@patchplane/observability'
import { PLUGIN_BOUNDARY_VERSION } from '@patchplane/plugins'
import * as Effect from 'effect/Effect'

/**
 * Phase-0 Cloudflare Workers Paid (`AlchemyCloudflareCluster`) boundary seam.
 * Uses request-scoped `AnalyticsService` flushed via `ctx.waitUntil`.
 */
export const workerHealthCheck = Effect.fn('Worker.healthCheck')(function* () {
  const response: HealthCheckResponse = {
    status: 'ok',
    service: '@patchplane/worker',
    version: PLUGIN_BOUNDARY_VERSION,
  }
  return yield* Effect.succeed(response).pipe(
    withObservedSpan('Worker.healthCheck.respond'),
  )
})

export const traceWorkerCommandRef = Effect.fn('Worker.traceCommandRef')(
  function* (ref: ChangeRequestCommandRef, organizationId: OrganizationId) {
    const analytics = yield* AnalyticsService
    const summary = yield* describeCommandRef(ref)
    yield* analytics.record('worker.command_ref.traced', {
      organizationId,
      surface: ref.surface,
    })
    return summary
  },
)
