import { describeCommandRef } from '@patchplane/core'
import type { ChangeRequestCommandRef } from '@patchplane/contracts'
import type { InterfaceSurface } from '@patchplane/domain'
import { AnalyticsServiceNoopLayer } from '@patchplane/observability'
import * as Effect from 'effect/Effect'

/**
 * Phase-0 plugin boundary seam.
 * Phase 1–5 wire `@effect/sql-pg`, GitHub App, WorkOS, R2/S3, Daytona/E2B `CreateSandbox`,
 * Stage-2 KVM, and OTLP exporters behind `@patchplane/core` service ports here.
 */
export const PLUGIN_BOUNDARY_VERSION = '2.0.0-phase0' as const

export const defaultTelemetryPluginLayer = AnalyticsServiceNoopLayer

export const inspectPluginCommandRef = (
  ref: ChangeRequestCommandRef,
): Effect.Effect<{
  readonly summary: string
  readonly surface: InterfaceSurface
}> =>
  Effect.map(describeCommandRef(ref), (summary) => ({
    summary,
    surface: ref.surface,
  }))
