import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { AuthorityPolicyConfig } from '@patchplane/core/services/AuthorityService'
import { MeteringGatewayPolicyConfig } from '@patchplane/core/services/MeteringGatewayService'
import { SandboxSecurityPolicyConfig } from '@patchplane/core/services/SandboxSecurityService'
import {
  AnalyticsConfig,
  AnalyticsService,
} from '@patchplane/observability/AnalyticsService'
import {
  makeInMemoryDefectReporter,
  reportDefectIfConfigured,
} from '@patchplane/observability/DefectReporter'
import {
  makeRedactedLoggerLayer,
  ObservabilityLongLivedFromConfigLive,
  ObservabilityRequestScopedFromConfigLive,
} from '@patchplane/observability/Observability'
import {
  REDACTED_PLACEHOLDER,
  scanSerializedTelemetryForSecrets,
} from '@patchplane/observability/Redaction'
import { GitHubForgeConfig } from '@patchplane/plugins/github/github-forge-plugin'
import { PostgresSqlClientFromConfig } from '@patchplane/plugins/postgres/pg-client'
import { DaytonaHttpCredentialsConfig } from '@patchplane/plugins/sandbox/daytona-raw-transport-http'
import { DaytonaProviderConfig } from '@patchplane/plugins/sandbox/daytona-sandbox-provider'
import { WorkosAuthConfig } from '@patchplane/plugins/workos/workos-auth-plugin'
import { runEffectScenario } from '@patchplane/testing'
import {
  ControlPlaneConfigLayer,
  makeControlPlaneRuntime,
  WORKER_VERSION,
  workerHealthCheck,
} from './index.ts'

const encodeUnknownJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

const syntheticSecret = (prefix: string): string =>
  `${prefix}_${Str.repeat(36)('a')}`

const makeCapturingHttpClientLayer = (capturedBodies: Array<string>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body = Match.value(request.body).pipe(
          Match.tag('Uint8Array', (raw) => new TextDecoder().decode(raw.body)),
          Match.orElse(() => ''),
        )
        capturedBodies.push(body)
        return HttpClientResponse.fromWeb(
          request,
          new Response('{"status":1}', { status: 200 }),
        )
      }),
    ),
  )

const makeValidControlPlaneEnv = (
  overrides: Readonly<Record<string, string | undefined>> = {},
): Readonly<Record<string, string | undefined>> => ({
  PATCHPLANE_INBOX_RP_ID: 'inbox.patchplane.dev',
  PATCHPLANE_LIVE_PERMISSION_MAX_AGE_MS: '25000',
  PATCHPLANE_METERING_GATEWAY_HOST: 'meter.patchplane.dev',
  PATCHPLANE_PINNED_PACKAGE_MIRROR_HOSTS: 'registry.npmjs.org, pypi.org',
  PATCHPLANE_CONTROL_PLANE_HOSTS: 'api.patchplane.dev, control.patchplane.dev',
  PATCHPLANE_SANDBOX_DEFAULT_TTL_SECONDS: '900',
  PATCHPLANE_VIRTUAL_KEY_MAX_TTL_MS: '600000',
  PATCHPLANE_MCP_STOP_MAX_REQUESTS: '5',
  PATCHPLANE_MCP_STOP_WINDOW_MS: '60000',
  PATCHPLANE_DAYTONA_DELETION_READBACK_POLLS: '6',
  PATCHPLANE_DAYTONA_DELETION_POLL_INTERVAL_MS: '100',
  DAYTONA_API_KEY: syntheticSecret('dtn_key'),
  DAYTONA_API_URL: 'https://daytona.patchplane.test/api',
  WORKOS_CLIENT_ID: 'client_test_patchplane_01',
  WORKOS_AUTHORIZE_BASE_URL: 'https://auth.patchplane.dev',
  WORKOS_ALLOWED_REDIRECT_URIS:
    'https://inbox.patchplane.dev/auth/callback, https://staging.patchplane.dev/auth/callback',
  WORKOS_API_KEY: syntheticSecret('workos_key'),
  GITHUB_WEBHOOK_SECRET: syntheticSecret('whsec'),
  GITHUB_APP_ID: '424242',
  GITHUB_APP_PRIVATE_KEY: syntheticSecret('gh_pem'),
  PATCHPLANE_ANALYTICS_HOST: 'https://ingest.patchplane.dev',
  PATCHPLANE_ANALYTICS_KEY: syntheticSecret('ingest'),
  PATCHPLANE_ANALYTICS_DISTINCT_ID: 'worker-eu-west-1',
  PATCHPLANE_ANALYTICS_ENABLED: 'true',
  PATCHPLANE_RUNTIME_HOST: 'cloudflare-workers',
  ...overrides,
})

describe('Worker effect/Config & Observability Wiring Scenarios', () => {
  it.effect(
    'Given ConfigProvider.fromEnvRecord inputs, When ControlPlaneConfigLayer and PostgresSqlClientFromConfig decode valid and invalid records, Then all configs load with Redacted secrets and fail closed on security-bound violations',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const envs = yield* given(
            'valid and security-violating ConfigProvider environment records',
            Effect.succeed({
              validEnv: makeValidControlPlaneEnv(),
              oversizedPermAgeEnv: makeValidControlPlaneEnv({
                PATCHPLANE_LIVE_PERMISSION_MAX_AGE_MS: '60000',
              }),
              oversizedSandboxTtlEnv: makeValidControlPlaneEnv({
                PATCHPLANE_SANDBOX_DEFAULT_TTL_SECONDS: '99999',
              }),
              emptyRedirectsEnv: makeValidControlPlaneEnv({
                WORKOS_ALLOWED_REDIRECT_URIS: ' ,  ',
              }),
              weakRemotePgEnv: {
                DATABASE_URL:
                  'postgres://patchplane_app:pw@db.remote.example.com:5432/patchplane?sslmode=disable',
              },
            }),
          )

          const result = yield* when(
            'ControlPlaneConfigLayer and PostgresSqlClientFromConfig evaluate each ConfigProvider',
            Effect.gen(function* () {
              const capturedBodies: Array<string> = []
              const httpLayer = makeCapturingHttpClientLayer(capturedBodies)

              const buildConfigForEnv = (
                record: Readonly<Record<string, string | undefined>>,
              ) =>
                ControlPlaneConfigLayer.pipe(
                  Layer.provide(httpLayer),
                  Layer.provide(
                    ConfigProvider.layer(ConfigProvider.fromEnvRecord(record)),
                  ),
                  Layer.build,
                )

              const validServices = yield* buildConfigForEnv(envs.validEnv)
              const oversizedPermExit = yield* Effect.exit(
                buildConfigForEnv(envs.oversizedPermAgeEnv),
              )
              const oversizedTtlExit = yield* Effect.exit(
                buildConfigForEnv(envs.oversizedSandboxTtlEnv),
              )
              const emptyRedirectsExit = yield* Effect.exit(
                buildConfigForEnv(envs.emptyRedirectsEnv),
              )
              const weakPgExit = yield* PostgresSqlClientFromConfig.pipe(
                Layer.provide(
                  ConfigProvider.layer(
                    ConfigProvider.fromEnvRecord(envs.weakRemotePgEnv),
                  ),
                ),
                Layer.build,
                Effect.exit,
              )

              return {
                authority: Context.get(validServices, AuthorityPolicyConfig),
                sandbox: Context.get(
                  validServices,
                  SandboxSecurityPolicyConfig,
                ),
                metering: Context.get(
                  validServices,
                  MeteringGatewayPolicyConfig,
                ),
                workos: Context.get(validServices, WorkosAuthConfig),
                github: Context.get(validServices, GitHubForgeConfig),
                daytona: Context.get(validServices, DaytonaProviderConfig),
                daytonaCreds: Context.get(
                  validServices,
                  DaytonaHttpCredentialsConfig,
                ),
                analytics: Context.get(validServices, AnalyticsConfig),
                oversizedPermExit,
                oversizedTtlExit,
                emptyRedirectsExit,
                weakPgExit,
              }
            }).pipe(Effect.scoped),
          )

          yield* then(
            'valid configs decode with Redacted secrets and every out-of-range or insecure TLS config fails closed',
            Effect.sync(() => {
              expect(result.authority.expectedInboxRpId).toBe(
                'inbox.patchplane.dev',
              )
              expect(result.authority.livePermissionMaxAgeMs).toBe(25_000)

              expect(result.sandbox.egressContext.meteringGatewayHost).toBe(
                'meter.patchplane.dev',
              )
              expect(
                result.sandbox.egressContext.pinnedPackageMirrorHosts,
              ).toEqual(['registry.npmjs.org', 'pypi.org'])
              expect(result.sandbox.egressContext.controlPlaneHosts).toEqual([
                'api.patchplane.dev',
                'control.patchplane.dev',
              ])
              expect(result.sandbox.defaultTtlSeconds).toBe(900)

              expect(result.metering.gatewayHost).toBe('meter.patchplane.dev')
              expect(result.metering.virtualKeyMaxTtlMs).toBe(600_000)
              expect(result.metering.mcpStopMaxRequestsPerWindow).toBe(5)
              expect(result.metering.mcpStopWindowMs).toBe(60_000)

              expect(result.workos.clientId).toBe('client_test_patchplane_01')
              expect(result.workos.allowedRedirectUris).toEqual([
                'https://inbox.patchplane.dev/auth/callback',
                'https://staging.patchplane.dev/auth/callback',
              ])

              expect(Redacted.isRedacted(result.github.webhookSecret)).toBe(
                true,
              )
              expect(result.daytona.deletionReadbackPolls).toBe(6)
              expect(result.daytona.deletionPollIntervalMs).toBe(100)
              expect(Redacted.isRedacted(result.daytonaCreds.apiKey)).toBe(true)
              expect(result.daytonaCreds.apiBaseUrl).toBe(
                'https://daytona.patchplane.test/api',
              )

              expect(Redacted.isRedacted(result.analytics.ingestKey)).toBe(true)
              expect(result.analytics.enabled).toEqual(Option.some(true))
              expect(result.analytics.runtimeHost).toBe('cloudflare-workers')

              expect(Exit.isFailure(result.oversizedPermExit)).toBe(true)
              expect(Exit.isFailure(result.oversizedTtlExit)).toBe(true)
              expect(Exit.isFailure(result.emptyRedirectsExit)).toBe(true)
              expect(Exit.isFailure(result.weakPgExit)).toBe(true)
              if (Exit.isFailure(result.weakPgExit)) {
                const err = Cause.findErrorOption(result.weakPgExit.cause)
                expect(Option.isSome(err)).toBe(true)
                if (Option.isSome(err)) {
                  expect(err.value._tag).toBe('PostgresTlsPolicyError')
                }
              }
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given ObservabilityRequestScopedFromConfigLive and ObservabilityLongLivedFromConfigLive wired via makeControlPlaneRuntime, When workerHealthCheck runs under enabled and CI/DNT configs and secret-bearing defects are reported, Then analytics flushes when enabled, suppresses under CI/DNT, and redacts every logged defect',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const state = yield* given(
            'enabled, CI opt-out, and DNT opt-out ConfigProvider records plus an in-memory defect reporter',
            Effect.gen(function* () {
              const inMemoryReporter = yield* makeInMemoryDefectReporter
              return {
                enabledEnv: makeValidControlPlaneEnv({
                  PATCHPLANE_ANALYTICS_ENABLED: 'true',
                }),
                ciOptOutEnv: makeValidControlPlaneEnv({
                  PATCHPLANE_ANALYTICS_ENABLED: undefined,
                  CI: 'true',
                }),
                dntOptOutEnv: makeValidControlPlaneEnv({
                  PATCHPLANE_ANALYTICS_ENABLED: undefined,
                  DO_NOT_TRACK: '1',
                }),
                leakedToken: syntheticSecret('ghp'),
                inMemoryReporter,
              }
            }),
          )

          const outcome = yield* when(
            'ManagedRuntime executes workerHealthCheck, flushes analytics, and reports scrubbed defects across request-scoped and long-lived observability layers',
            Effect.gen(function* () {
              const enabledBodies: Array<string> = []
              const logEntries: Array<Readonly<Record<string, unknown>>> = []

              const enabledRuntime = makeControlPlaneRuntime(
                makeRedactedLoggerLayer((entry) => {
                  logEntries.push(entry)
                }).pipe(
                  Layer.provideMerge(
                    ObservabilityRequestScopedFromConfigLive.pipe(
                      Layer.provide(
                        makeCapturingHttpClientLayer(enabledBodies),
                      ),
                      Layer.provide(SecureRandom.layerWebCrypto),
                      Layer.provide(
                        ConfigProvider.layer(
                          ConfigProvider.fromEnvRecord(state.enabledEnv),
                        ),
                      ),
                    ),
                  ),
                ),
              )

              const health = yield* Effect.gen(function* () {
                const ctx = yield* enabledRuntime.contextEffect
                const res = yield* workerHealthCheck().pipe(Effect.provide(ctx))
                const analytics = Context.get(ctx, AnalyticsService)
                yield* analytics.flush
                yield* reportDefectIfConfigured({
                  operation: 'Worker.boundaryCheck',
                  cause: Cause.die(
                    new Error(`upstream bearer ${state.leakedToken}`),
                  ),
                  attributes: {
                    authorization: `Bearer ${state.leakedToken}`,
                    attemptId: 'att_obs_1',
                  },
                }).pipe(Effect.provide(ctx))
                return res
              }).pipe(Effect.ensuring(enabledRuntime.disposeEffect))

              const ciBodies: Array<string> = []
              const ciRuntime = makeControlPlaneRuntime(
                ObservabilityLongLivedFromConfigLive.pipe(
                  Layer.provide(makeCapturingHttpClientLayer(ciBodies)),
                  Layer.provide(SecureRandom.layerWebCrypto),
                  Layer.provide(
                    ConfigProvider.layer(
                      ConfigProvider.fromEnvRecord(state.ciOptOutEnv),
                    ),
                  ),
                ),
              )
              const ciRecorded = yield* Effect.gen(function* () {
                const ctx = yield* ciRuntime.contextEffect
                const analytics = Context.get(ctx, AnalyticsService)
                const recorded = yield* analytics.record('worker.ci_probe')
                yield* analytics.flush
                return recorded
              }).pipe(Effect.ensuring(ciRuntime.disposeEffect))

              const dntBodies: Array<string> = []
              const dntServices =
                yield* ObservabilityRequestScopedFromConfigLive.pipe(
                  Layer.provide(makeCapturingHttpClientLayer(dntBodies)),
                  Layer.provide(SecureRandom.layerWebCrypto),
                  Layer.provide(
                    ConfigProvider.layer(
                      ConfigProvider.fromEnvRecord(state.dntOptOutEnv),
                    ),
                  ),
                  Layer.build,
                )
              const dntRecorded = yield* Context.get(
                dntServices,
                AnalyticsService,
              ).record('worker.dnt_probe')

              const reporterServices = yield* Layer.build(
                state.inMemoryReporter.layer,
              )
              yield* reportDefectIfConfigured({
                operation: 'Worker.inMemoryProbe',
                cause: Cause.die(new TypeError(`raw ${state.leakedToken}`)),
                attributes: {
                  token: state.leakedToken,
                  surface: 'worker',
                },
              }).pipe(Effect.provide(reporterServices))
              const recordedDefects = yield* state.inMemoryReporter.read

              const serializedLogs = yield* encodeUnknownJson(logEntries)
              const serializedDefects =
                yield* encodeUnknownJson(recordedDefects)

              return {
                health,
                enabledBodies,
                logEntries,
                serializedLogs,
                recordedDefects,
                serializedDefects,
                ciRecorded,
                ciBodies,
                dntRecorded,
                dntBodies,
              }
            }).pipe(Effect.scoped),
          )

          yield* then(
            'health check succeeds, analytics respects enabled and CI/DNT opt-outs, and both redacted logger and DefectReporter scrub every secret',
            Effect.gen(function* () {
              expect(outcome.health).toEqual({
                status: 'ok',
                service: '@patchplane/worker',
                version: WORKER_VERSION,
              })
              expect(outcome.enabledBodies.length).toBe(1)
              expect(outcome.enabledBodies[0]).toContain(
                'worker.health_checked',
              )
              expect(outcome.ciRecorded).toBe(false)
              expect(outcome.ciBodies.length).toBe(0)
              expect(outcome.dntRecorded).toBe(false)
              expect(outcome.dntBodies.length).toBe(0)

              expect(outcome.logEntries.length).toBeGreaterThanOrEqual(1)
              expect(outcome.serializedLogs).not.toContain(state.leakedToken)
              expect(outcome.serializedLogs).toContain(REDACTED_PLACEHOLDER)
              yield* scanSerializedTelemetryForSecrets(
                outcome.serializedLogs,
                'worker.logs',
              )

              expect(outcome.recordedDefects.length).toBe(1)
              expect(Arr.head(outcome.recordedDefects)).toEqual(
                Option.some({
                  operation: 'Worker.inMemoryProbe',
                  errorTag: 'TypeError',
                  attributes: {
                    token: REDACTED_PLACEHOLDER,
                    surface: 'worker',
                  },
                }),
              )
              expect(outcome.serializedDefects).not.toContain(state.leakedToken)
              yield* scanSerializedTelemetryForSecrets(
                outcome.serializedDefects,
                'worker.defects',
              )
            }),
          )
        }),
      ),
  )
})
