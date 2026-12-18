import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import type { HealthCheckResponse } from '@patchplane/contracts/schemas'
import { ChangeRequestEntityLive } from '@patchplane/core/entities/ChangeRequestEntityLive'
import { OrganizationInboxEntityLive } from '@patchplane/core/entities/OrganizationInboxEntityLive'
import {
  AuthorityPolicyConfigFromConfig,
  AuthorityServiceLive,
} from '@patchplane/core/services/AuthorityService'
import { MeteringGatewayPolicyConfigFromConfig } from '@patchplane/core/services/MeteringGatewayService'
import { SandboxSecurityPolicyConfigFromConfig } from '@patchplane/core/services/SandboxSecurityService'
import { WebAuthnStepUpServiceLive } from '@patchplane/core/services/WebAuthnStepUpService'
import {
  AnalyticsConfigFromConfig,
  AnalyticsService,
} from '@patchplane/observability/AnalyticsService'
import {
  ObservabilityRequestScopedLive,
  withObservedSpan,
} from '@patchplane/observability/Observability'
import {
  GitHubForgeConfigFromConfig,
  GitHubForgePluginLive,
} from '@patchplane/plugins/github/github-forge-plugin'
import { AuthorityStorePgLive } from '@patchplane/plugins/postgres/authority-store-pg'
import { DaytonaProviderConfigFromConfig } from '@patchplane/plugins/sandbox/daytona-sandbox-provider'
import { SimpleWebAuthnVerifierLive } from '@patchplane/plugins/webauthn/simplewebauthn-verifier'
import {
  WorkosAuthConfigFromConfig,
  WorkosAuthPluginLive,
  WorkosCredentialsFromConfig,
} from '@patchplane/plugins/workos/workos-auth-plugin'

export const WORKER_VERSION = '2.0.0-phase2'

/**
 * Composable control-plane `effect/Config` layer reading all Patchplane
 * service, plugin, and observability configuration from the active
 * `ConfigProvider` (fail-closed `ConfigError` on missing or out-of-range
 * settings; all secrets wrapped in `Redacted.Redacted`).
 *
 * @stability unstable
 */
export const ControlPlaneConfigLayer = Layer.mergeAll(
  AuthorityPolicyConfigFromConfig,
  SandboxSecurityPolicyConfigFromConfig,
  MeteringGatewayPolicyConfigFromConfig,
  WorkosAuthConfigFromConfig,
  WorkosCredentialsFromConfig,
  GitHubForgeConfigFromConfig,
  DaytonaProviderConfigFromConfig,
  AnalyticsConfigFromConfig,
)

/**
 * Composable Effect Cluster control-plane entity layer for Cloudflare Workers
 * Paid (`AlchemyCloudflareCluster`) and self-hosted Postgres runners.
 * Requires `Sharding`, `SqlClient`, `SecureRandom`, and `AuthorityPolicyConfig`
 * from the host runtime so self-hosted deployments can supply their own RP ID
 * and policy settings without hardcoding hosted defaults.
 *
 * @stability unstable
 */
export const ControlPlaneEntitiesLayer = Layer.mergeAll(
  ChangeRequestEntityLive,
  OrganizationInboxEntityLive,
).pipe(Layer.provide(AuthorityServiceLive), Layer.provide(AuthorityStorePgLive))

/**
 * Complete edge-composed control-plane host layer binding the Effect Cluster
 * entities, the cryptographic `WebAuthnStepUpServiceLive` (wired to
 * `SimpleWebAuthnVerifierLive` + `AuthorityStorePgLive`), the concrete WorkOS
 * AuthKit and GitHub App webhook/permissions plugins, and the serverless
 * `ObservabilityRequestScopedLive` layer (`RedactedConsoleLoggerLive`,
 * `DefectReporterLive`, and `AnalyticsServiceRequestScopedLayer`).
 *
 * @stability unstable
 */
const ControlPlaneDependencyPortsLayer = Layer.mergeAll(
  WebAuthnStepUpServiceLive.pipe(
    Layer.provide(SimpleWebAuthnVerifierLive),
    Layer.provide(AuthorityStorePgLive),
  ),
  WorkosAuthPluginLive,
  GitHubForgePluginLive,
)

/** @stability unstable */
export const ControlPlaneHostLayer = Layer.mergeAll(
  ControlPlaneEntitiesLayer.pipe(
    Layer.provideMerge(ControlPlaneDependencyPortsLayer),
  ),
  ObservabilityRequestScopedLive,
)

/**
 * Production host layer wiring `ControlPlaneHostLayer` directly to
 * `ControlPlaneConfigLayer` so Cloudflare Workers (`ConfigProvider.fromEnvRecord(env)`)
 * and self-hosted runners load every policy, secret, and observability setting
 * through `effect/Config`.
 *
 * @stability unstable
 */
export const ControlPlaneHostFromConfigLayer = ControlPlaneHostLayer.pipe(
  Layer.provide(ControlPlaneConfigLayer),
)

/**
 * Canonical host execution boundary for the control-plane Worker: builds a
 * scoped `ManagedRuntime` over the composed host layer (raw `Effect.runPromise`
 * is banned across the repository).
 */
export const makeControlPlaneRuntime = <R, E>(
  layer: Layer.Layer<R, E>,
): ManagedRuntime.ManagedRuntime<R, E> => ManagedRuntime.make(layer)

export const workerHealthCheck = Effect.fn('Worker.healthCheck')(function* () {
  const analytics = yield* AnalyticsService
  const response: HealthCheckResponse = {
    status: 'ok',
    service: '@patchplane/worker',
    version: WORKER_VERSION,
  }
  yield* analytics.record('worker.health_checked', {
    service: response.service,
  })
  return yield* Effect.succeed(response).pipe(
    withObservedSpan('Worker.healthCheck.respond'),
  )
})
