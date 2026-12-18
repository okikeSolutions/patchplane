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
import { DeviceVerificationServiceLive } from '@patchplane/core/services/DeviceVerificationService'
import {
  MeteringGatewayPolicyConfigFromConfig,
  MeteringGatewayServiceLive,
} from '@patchplane/core/services/MeteringGatewayService'
import {
  SandboxSecurityPolicyConfigFromConfig,
  SandboxSecurityServiceLive,
} from '@patchplane/core/services/SandboxSecurityService'
import { WebAuthnStepUpServiceLive } from '@patchplane/core/services/WebAuthnStepUpService'
import { CleanupSandboxWorkflowLayer } from '@patchplane/core/workflows/CleanupSandboxWorkflow'
import { VerificationAttemptWorkflowLayer } from '@patchplane/core/workflows/VerificationAttemptWorkflow'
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
import {
  GitHubGraphQlRepoLocatorLive,
  GitHubSourceFetchPluginLive,
} from '@patchplane/plugins/github/github-source-fetch-plugin'
import { AuthorityStorePgLive } from '@patchplane/plugins/postgres/authority-store-pg'
import { ExecutionStoresPgLive } from '@patchplane/plugins/postgres/execution-stores-pg'
import { VerifierLedgerStorePgLive } from '@patchplane/plugins/postgres/verifier-ledger-store-pg'
import {
  DaytonaHttpCredentialsFromConfig,
  DaytonaRawTransportLive,
} from '@patchplane/plugins/sandbox/daytona-raw-transport-http'
import {
  DaytonaProviderConfigFromConfig,
  DaytonaSandboxProviderLive,
} from '@patchplane/plugins/sandbox/daytona-sandbox-provider'
import { SimpleWebAuthnVerifierLive } from '@patchplane/plugins/webauthn/simplewebauthn-verifier'
import {
  WorkosAuthConfigFromConfig,
  WorkosAuthPluginLive,
  WorkosCredentialsFromConfig,
} from '@patchplane/plugins/workos/workos-auth-plugin'

export const WORKER_VERSION = '2.0.0'

/**
 * Composable control-plane `effect/Config` layer reading all Patchplane
 * service, plugin, sandbox, and observability configuration from the active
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
  DaytonaHttpCredentialsFromConfig,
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

const ControlPlaneDependencyPortsLayer = Layer.mergeAll(
  WebAuthnStepUpServiceLive.pipe(
    Layer.provide(SimpleWebAuthnVerifierLive),
    Layer.provide(AuthorityStorePgLive),
  ),
  WorkosAuthPluginLive,
  GitHubForgePluginLive,
)

/**
 * Live storage & provider plugins: PostgreSQL 17 verifier ledger +
 * queue/metering/device execution stores (`FORCE RLS`), live GitHub
 * tarball-by-SHA `SourceFetchPort`, and live Daytona HTTP `SandboxProviderPort`.
 *
 * @stability unstable
 */
export const ControlPlaneVerificationPluginsLayer = Layer.mergeAll(
  VerifierLedgerStorePgLive,
  ExecutionStoresPgLive,
  GitHubSourceFetchPluginLive.pipe(Layer.provide(GitHubGraphQlRepoLocatorLive)),
  DaytonaSandboxProviderLive.pipe(Layer.provide(DaytonaRawTransportLive)),
)

/**
 * Composed verification services and durable workflows
 * (`SandboxSecurityService`, `MeteringGatewayService`,
 * `DeviceVerificationService`, `CleanupSandboxWorkflow`, and
 * `VerificationAttemptWorkflow`) wired to live PostgreSQL 17, GitHub source
 * fetch, and Daytona HTTP plugins.
 *
 * @stability unstable
 */
export const ControlPlaneVerificationWorkflowsLayer = Layer.mergeAll(
  CleanupSandboxWorkflowLayer,
  VerificationAttemptWorkflowLayer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      SandboxSecurityServiceLive,
      MeteringGatewayServiceLive,
      DeviceVerificationServiceLive,
    ),
  ),
  Layer.provideMerge(ControlPlaneVerificationPluginsLayer),
)

/**
 * Complete edge-composed control-plane host layer binding the Effect Cluster
 * entities, WebAuthn step-up, WorkOS AuthKit, GitHub App forge plugins, and
 * serverless `ObservabilityRequestScopedLive`.
 *
 * @stability unstable
 */
export const ControlPlaneHostLayer = Layer.mergeAll(
  ControlPlaneEntitiesLayer.pipe(
    Layer.provideMerge(ControlPlaneDependencyPortsLayer),
  ),
  ObservabilityRequestScopedLive,
)

/**
 * Production host layer wiring both `ControlPlaneHostLayer` and
 * `ControlPlaneVerificationWorkflowsLayer` directly to
 * `ControlPlaneConfigLayer` so Cloudflare Workers
 * (`ConfigProvider.fromEnvRecord(env)`) and self-hosted runners load every
 * policy, secret, plugin, workflow, and observability layer through
 * `effect/Config`.
 *
 * @stability unstable
 */
export const ControlPlaneHostFromConfigLayer = Layer.mergeAll(
  ControlPlaneHostLayer,
  ControlPlaneVerificationWorkflowsLayer,
).pipe(Layer.provide(ControlPlaneConfigLayer))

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
