import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as DateTime from 'effect/DateTime'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Random from 'effect/Random'
import * as Redacted from 'effect/Redacted'
import * as Ref from 'effect/Ref'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as Str from 'effect/String'
import type { InterfaceSurface, OrganizationId } from '@patchplane/domain/ids'
import {
  sanitizeTelemetryRecord,
  sanitizeTelemetryString,
} from './Redaction.ts'

export interface BufferedAnalyticsEvent {
  readonly uuid: string
  readonly event: string
  readonly properties: Readonly<Record<string, unknown>>
  readonly capturedAt: string
  readonly anonymous: boolean
}

export interface AnalyticsConfigShape {
  readonly ingestHost: string
  readonly ingestKey: Redacted.Redacted
  readonly enabled: Option.Option<boolean>
  readonly policyDenied: boolean
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly distinctId: string
  readonly serviceVersion: string
  readonly runtimeHost: 'cloudflare-workers' | 'self-hosted' | 'cli' | 'test'
  readonly flushBatchSize: number
  readonly maxBufferedEvents: number
  readonly flushIntervalMs: number
  readonly sendTimeoutMs: number
  readonly shutdownFlushTimeoutMs: number
  readonly maxBatchRetryMs: number
  readonly retryBaseDelayMs: number
  readonly retryMaxDelayMs: number
}

export class AnalyticsConfig extends Context.Service<
  AnalyticsConfig,
  AnalyticsConfigShape
>()('@patchplane/observability/AnalyticsService/AnalyticsConfig') {}

export interface OrgSurfaceObservation {
  readonly organizationId: OrganizationId
  readonly surface: InterfaceSurface
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** Queues a sanitized analytics event; returns false if telemetry is disabled. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      options?: { readonly anonymous?: boolean },
    ) => Effect.Effect<boolean>

    /** Flushes pending buffered events with single-flight locking and backoff. */
    readonly flush: Effect.Effect<void>

    /**
     * Records `org.surface_observed` once per process per `(org, surface)` up
     * to a strict in-memory cap for bounded deduplicated reporting.
     */
    readonly recordOrgSurfaces: (
      observations: ReadonlyArray<OrgSurfaceObservation>,
    ) => Effect.Effect<void>
  }
>()('@patchplane/observability/AnalyticsService') {}

interface DeliveryState {
  readonly failedBatch: ReadonlyArray<BufferedAnalyticsEvent>
  readonly batchAttempts: number
  readonly firstFailedAt: number
  readonly failures: number
  readonly retryAt: number
}

const DEFAULT_FLUSH_INTERVAL_MS = 10_000
const DEFAULT_SEND_TIMEOUT_MS = 10_000
const DEFAULT_SHUTDOWN_FLUSH_TIMEOUT_MS = 1_000
const DEFAULT_MAX_BATCH_RETRY_MS = 30 * 60_000
const DEFAULT_RETRY_BASE_DELAY_MS = 2_000
const DEFAULT_RETRY_MAX_DELAY_MS = 300_000
const DEFAULT_FLUSH_BATCH_SIZE = 20
const DEFAULT_MAX_BUFFERED_EVENTS = 1_000
const MAX_RECORDED_ORG_SURFACES = 1_000
const REJECTED_BATCH_STATUSES = new Set([400, 401, 413])

const CI_ENV_KEYS: ReadonlyArray<string> = [
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'BUILDKITE',
  'CIRCLECI',
  'JENKINS_URL',
  'TF_BUILD',
]

export const isCiEnvironment = (
  env: Readonly<Record<string, string | undefined>>,
): boolean => {
  for (const key of CI_ENV_KEYS) {
    const raw = env[key]
    if (
      raw !== undefined &&
      raw !== '' &&
      raw !== '0' &&
      Str.toLowerCase(raw) !== 'false'
    ) {
      return true
    }
  }
  return false
}

export const isDoNotTrackSet = (
  env: Readonly<Record<string, string | undefined>>,
): boolean => {
  const dnt = env.DO_NOT_TRACK ?? env.DNT
  if (dnt === undefined) return false
  const normalized = Str.toLowerCase(Str.trim(dnt))
  return normalized === '1' || normalized === 'true'
}

export const defaultAnalyticsConfig = (
  overrides: Partial<AnalyticsConfigShape> & {
    readonly ingestHost: string
    readonly ingestKey: Redacted.Redacted
    readonly distinctId: string
  },
): AnalyticsConfigShape => ({
  enabled: Option.none(),
  policyDenied: false,
  environment: {},
  serviceVersion: '2.0.0-phase2',
  runtimeHost: 'cloudflare-workers',
  flushBatchSize: DEFAULT_FLUSH_BATCH_SIZE,
  maxBufferedEvents: DEFAULT_MAX_BUFFERED_EVENTS,
  flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
  sendTimeoutMs: DEFAULT_SEND_TIMEOUT_MS,
  shutdownFlushTimeoutMs: DEFAULT_SHUTDOWN_FLUSH_TIMEOUT_MS,
  maxBatchRetryMs: DEFAULT_MAX_BATCH_RETRY_MS,
  retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
  retryMaxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
  ...overrides,
})

const PositiveIntSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(Schema.Int.check(Schema.isGreaterThan(0))),
)

const AnalyticsRuntimeHostConfig = Config.Literals(
  ['cloudflare-workers', 'self-hosted', 'cli', 'test'],
  'PATCHPLANE_RUNTIME_HOST',
).pipe(Config.withDefault('cloudflare-workers' as const))

/**
 * Loads `AnalyticsConfig` declaratively through `effect/Config` and the active
 * `ConfigProvider` (Cloudflare Workers `env` via `ConfigProvider.fromEnvRecord`
 * or process environment). Automatically propagates CI and `DO_NOT_TRACK` /
 * `DNT` opt-out flags from `ConfigProvider`.
 */
export const AnalyticsConfigFromConfig: Layer.Layer<
  AnalyticsConfig,
  Config.ConfigError
> = Layer.effect(
  AnalyticsConfig,
  Config.all({
    ingestHost: Config.NonEmptyString('PATCHPLANE_ANALYTICS_HOST').pipe(
      Config.withDefault('https://analytics.patchplane.invalid'),
    ),
    ingestKey: Config.Redacted('PATCHPLANE_ANALYTICS_KEY').pipe(
      Config.withDefault(Redacted.make('')),
    ),
    enabled: Config.option(Config.Boolean('PATCHPLANE_ANALYTICS_ENABLED')),
    policyDenied: Config.Boolean('PATCHPLANE_ANALYTICS_POLICY_DENIED').pipe(
      Config.withDefault(false),
    ),
    distinctId: Config.NonEmptyString('PATCHPLANE_ANALYTICS_DISTINCT_ID').pipe(
      Config.withDefault('patchplane-worker'),
    ),
    serviceVersion: Config.NonEmptyString('PATCHPLANE_SERVICE_VERSION').pipe(
      Config.withDefault('2.0.0-phase2'),
    ),
    runtimeHost: AnalyticsRuntimeHostConfig,
    flushBatchSize: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_FLUSH_BATCH_SIZE',
    ).pipe(Config.withDefault(DEFAULT_FLUSH_BATCH_SIZE)),
    maxBufferedEvents: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_MAX_BUFFERED_EVENTS',
    ).pipe(Config.withDefault(DEFAULT_MAX_BUFFERED_EVENTS)),
    flushIntervalMs: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_FLUSH_INTERVAL_MS',
    ).pipe(Config.withDefault(DEFAULT_FLUSH_INTERVAL_MS)),
    sendTimeoutMs: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_SEND_TIMEOUT_MS',
    ).pipe(Config.withDefault(DEFAULT_SEND_TIMEOUT_MS)),
    shutdownFlushTimeoutMs: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_SHUTDOWN_FLUSH_TIMEOUT_MS',
    ).pipe(Config.withDefault(DEFAULT_SHUTDOWN_FLUSH_TIMEOUT_MS)),
    maxBatchRetryMs: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_MAX_BATCH_RETRY_MS',
    ).pipe(Config.withDefault(DEFAULT_MAX_BATCH_RETRY_MS)),
    retryBaseDelayMs: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_RETRY_BASE_DELAY_MS',
    ).pipe(Config.withDefault(DEFAULT_RETRY_BASE_DELAY_MS)),
    retryMaxDelayMs: Config.schema(
      PositiveIntSchema,
      'PATCHPLANE_ANALYTICS_RETRY_MAX_DELAY_MS',
    ).pipe(Config.withDefault(DEFAULT_RETRY_MAX_DELAY_MS)),
    ciEnv: Config.all({
      CI: Config.option(Config.String('CI')),
      GITHUB_ACTIONS: Config.option(Config.String('GITHUB_ACTIONS')),
      GITLAB_CI: Config.option(Config.String('GITLAB_CI')),
      BUILDKITE: Config.option(Config.String('BUILDKITE')),
      CIRCLECI: Config.option(Config.String('CIRCLECI')),
      JENKINS_URL: Config.option(Config.String('JENKINS_URL')),
      TF_BUILD: Config.option(Config.String('TF_BUILD')),
      DO_NOT_TRACK: Config.option(Config.String('DO_NOT_TRACK')),
      DNT: Config.option(Config.String('DNT')),
    }),
  }).pipe(
    Config.map(({ ciEnv, ...rest }): AnalyticsConfigShape => ({
      ...rest,
      environment: {
        CI: Option.getOrUndefined(ciEnv.CI),
        GITHUB_ACTIONS: Option.getOrUndefined(ciEnv.GITHUB_ACTIONS),
        GITLAB_CI: Option.getOrUndefined(ciEnv.GITLAB_CI),
        BUILDKITE: Option.getOrUndefined(ciEnv.BUILDKITE),
        CIRCLECI: Option.getOrUndefined(ciEnv.CIRCLECI),
        JENKINS_URL: Option.getOrUndefined(ciEnv.JENKINS_URL),
        TF_BUILD: Option.getOrUndefined(ciEnv.TF_BUILD),
        DO_NOT_TRACK: Option.getOrUndefined(ciEnv.DO_NOT_TRACK),
        DNT: Option.getOrUndefined(ciEnv.DNT),
      },
    })),
  ),
)

const retryDelayMs = (
  failures: number,
  random: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number => {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (failures - 1))
  return Math.round(ceiling / 2 + (ceiling / 2) * random)
}

const BatchPayloadSchema = Schema.Struct({
  api_key: Schema.String,
  batch: Schema.Array(
    Schema.Struct({
      uuid: Schema.String,
      event: Schema.String,
      timestamp: Schema.String,
      properties: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
})
const encodeBatchJson = Schema.encodeEffect(
  Schema.fromJsonString(BatchPayloadSchema),
)

const makeAnalyticsCore = Effect.gen(function* () {
  const config = yield* AnalyticsConfig
  const httpClient = yield* HttpClient.HttpClient
  const crypto = yield* SecureRandom.SecureRandom

  const requestedEnabled = Option.getOrElse(config.enabled, () => true)
  // Policy, CI, and DNT opt-out always switch telemetry off; explicit opt-in
  // can never force telemetry on in CI, under DO_NOT_TRACK, or when policyDenied.
  const isEnabled =
    requestedEnabled &&
    !isCiEnvironment(config.environment) &&
    !config.policyDenied &&
    !isDoNotTrackSet(config.environment) &&
    config.distinctId.length > 0

  const bufferRef = yield* Ref.make<ReadonlyArray<BufferedAnalyticsEvent>>([])
  const deliveryRef = yield* Ref.make<DeliveryState>({
    failedBatch: [],
    batchAttempts: 0,
    firstFailedAt: 0,
    failures: 0,
    retryAt: 0,
  })
  const recordedSurfacesRef = yield* Ref.make<ReadonlySet<string>>(new Set())
  const flushLock = yield* Semaphore.make(1)

  const enqueueBufferedEvent = (
    uuid: string,
    event: string,
    properties: Readonly<Record<string, unknown>> | undefined,
    anonymous: boolean,
  ) =>
    Effect.flatMap(DateTime.now, (now) =>
      Ref.modify(
        bufferRef,
        (
          current,
        ): readonly [
          { readonly dropped: boolean; readonly size: number },
          ReadonlyArray<BufferedAnalyticsEvent>,
        ] => {
          const sanitizedProperties = sanitizeTelemetryRecord({
            ...properties,
            serviceVersion: config.serviceVersion,
            runtimeHost: config.runtimeHost,
          })
          const nextEvent: BufferedAnalyticsEvent = {
            uuid,
            event: sanitizeTelemetryString(event),
            properties: sanitizedProperties,
            capturedAt: DateTime.formatIso(now),
            anonymous,
          }
          const appended = [...current, nextEvent]
          if (appended.length > config.maxBufferedEvents) {
            const trimmed = appended.slice(
              appended.length - config.maxBufferedEvents,
            )
            return [{ dropped: true, size: trimmed.length }, trimmed]
          }
          return [{ dropped: false, size: appended.length }, appended]
        },
      ),
    )

  const takeBatch = Ref.modify(bufferRef, (current) => {
    const batch = current.slice(0, config.flushBatchSize)
    return [batch, current.slice(batch.length)] as const
  })

  const sendBatch = (batch: ReadonlyArray<BufferedAnalyticsEvent>) =>
    Effect.gen(function* () {
      const apiKey = Redacted.value(config.ingestKey)
      const encoded = yield* encodeBatchJson({
        api_key: apiKey,
        batch: Arr.map(batch, (item) => ({
          uuid: item.uuid,
          event: item.event,
          timestamp: item.capturedAt,
          properties: {
            ...item.properties,
            distinct_id: Match.value(item.anonymous).pipe(
              Match.when(true, () => item.uuid),
              Match.when(false, () => config.distinctId),
              Match.exhaustive,
            ),
          },
        })),
      })
      const baseHost = Match.value(Str.endsWith('/')(config.ingestHost)).pipe(
        Match.when(true, () => Str.slice(0, -1)(config.ingestHost)),
        Match.when(false, () => config.ingestHost),
        Match.exhaustive,
      )
      const request = HttpClientRequest.post(`${baseHost}/batch/`).pipe(
        HttpClientRequest.bodyText(encoded, 'application/json'),
      )
      const response = yield* httpClient
        .execute(request)
        .pipe(Effect.timeout(Duration.millis(config.sendTimeoutMs)))
      yield* HttpClientResponse.filterStatusOk(response)
    })

  const flush: AnalyticsService['Service']['flush'] = Effect.gen(function* () {
    while (true) {
      const delivery = yield* Ref.get(deliveryRef)
      let batch = delivery.failedBatch
      if (batch.length === 0) {
        batch = yield* takeBatch
      }
      if (batch.length === 0) {
        return
      }

      const sent = yield* Effect.result(sendBatch(batch))
      if (Result.isSuccess(sent)) {
        yield* Ref.set(deliveryRef, {
          failedBatch: [],
          batchAttempts: 0,
          firstFailedAt: 0,
          failures: 0,
          retryAt: 0,
        })
        continue
      }

      const now = yield* Clock.currentTimeMillis
      const failures = delivery.failures + 1
      const batchAttempts = delivery.batchAttempts + 1
      const firstFailedAt = Match.value(delivery.batchAttempts).pipe(
        Match.when(0, () => now),
        Match.orElse(() => delivery.firstFailedAt),
      )
      const jitter = yield* Random.next
      const retryAt =
        now +
        retryDelayMs(
          failures,
          jitter,
          config.retryBaseDelayMs,
          config.retryMaxDelayMs,
        )
      const error = sent.failure
      const rejected =
        error._tag === 'HttpClientError' &&
        error.reason._tag === 'StatusCodeError' &&
        REJECTED_BATCH_STATUSES.has(error.reason.response.status)

      if (!rejected && now - firstFailedAt < config.maxBatchRetryMs) {
        yield* Ref.set(deliveryRef, {
          failedBatch: batch,
          batchAttempts,
          firstFailedAt,
          failures,
          retryAt,
        })
        yield* Effect.logDebug(
          'Failed to send Patchplane analytics batch; scheduled retry',
          { attempt: batchAttempts, events: batch.length },
        )
        return
      }

      yield* Ref.set(deliveryRef, {
        failedBatch: [],
        batchAttempts: 0,
        firstFailedAt: 0,
        failures: Match.value(rejected).pipe(
          Match.when(true, () => 0),
          Match.when(false, () => failures),
          Match.exhaustive,
        ),
        retryAt: Match.value(rejected).pipe(
          Match.when(true, () => 0),
          Match.when(false, () => retryAt),
          Match.exhaustive,
        ),
      })
      const dropReason = Match.value(rejected).pipe(
        Match.when(
          true,
          () => 'Dropped Patchplane analytics batch rejected by ingest',
        ),
        Match.when(
          false,
          () => 'Dropped Patchplane analytics batch after retry window expired',
        ),
        Match.exhaustive,
      )
      yield* Effect.logWarning(dropReason, {
        events: batch.length,
        attempts: batchAttempts,
      })
      return
    }
  }).pipe(flushLock.withPermits(1))

  const flushWhenDue = Effect.gen(function* () {
    const { retryAt } = yield* Ref.get(deliveryRef)
    const now = yield* Clock.currentTimeMillis
    if (now >= retryAt) {
      yield* flush
    }
  })

  const record: AnalyticsService['Service']['record'] = Effect.fn(
    'AnalyticsService.record',
  )(function* (event, properties, options) {
    if (!isEnabled) return false
    const uuid = yield* Effect.exit(crypto.uuidV7())
    if (Exit.isFailure(uuid)) return false
    const enqueueResult = yield* enqueueBufferedEvent(
      uuid.value,
      event,
      properties,
      options?.anonymous === true,
    )
    if (enqueueResult.dropped) {
      yield* Effect.logDebug(
        'Patchplane analytics buffer full; dropped oldest event',
        { size: enqueueResult.size, event },
      )
    }
    return true
  })

  const recordOrgSurfaces: AnalyticsService['Service']['recordOrgSurfaces'] =
    Effect.fn('AnalyticsService.recordOrgSurfaces')(function* (observations) {
      yield* Effect.forEach(
        observations,
        ({ organizationId, surface }) =>
          Ref.modify(recordedSurfacesRef, (seen) => {
            const key = `${organizationId}:${surface}`
            if (seen.has(key) || seen.size >= MAX_RECORDED_ORG_SURFACES) {
              return [false, seen] as const
            }
            const next = new Set(seen)
            next.add(key)
            return [true, next] as const
          }).pipe(
            Effect.flatMap((isNew) =>
              Match.value(isNew).pipe(
                Match.when(true, () =>
                  record('org.surface_observed', { organizationId, surface }),
                ),
                Match.when(false, () => Effect.void),
                Match.exhaustive,
              ),
            ),
          ),
        { concurrency: 1, discard: true },
      )
    })

  return {
    service: AnalyticsService.of({ record, flush, recordOrgSurfaces }),
    flush,
    flushWhenDue,
    config,
  } as const
})

/**
 * Long-lived host layer (self-hosted Postgres runners & CLI):
 * runs a scoped periodic flush loop and a bounded shutdown finalizer flush.
 *
 * @stability unstable
 */
export const AnalyticsServiceLongLivedLayer = Layer.effect(
  AnalyticsService,
  Effect.gen(function* () {
    const core = yield* makeAnalyticsCore
    yield* Duration.millis(core.config.flushIntervalMs).pipe(
      Effect.sleep,
      Effect.andThen(core.flushWhenDue),
      Effect.forever,
      Effect.forkScoped,
    )
    yield* Effect.addFinalizer(() =>
      core.flush.pipe(
        Effect.timeout(Duration.millis(core.config.shutdownFlushTimeoutMs)),
        Effect.ignore,
      ),
    )
    return core.service
  }),
)

/**
 * Serverless request-scoped layer (Cloudflare Workers Paid):
 * spawns zero background fibers; caller flushes explicitly inside `ctx.waitUntil`.
 *
 * @stability unstable
 */
export const AnalyticsServiceRequestScopedLayer = Layer.effect(
  AnalyticsService,
  makeAnalyticsCore.pipe(Effect.map((core) => core.service)),
)

export const AnalyticsServiceNoopLayer = Layer.succeed(
  AnalyticsService,
  AnalyticsService.of({
    record: () => Effect.succeed(false),
    flush: Effect.void,
    recordOrgSurfaces: () => Effect.void,
  }),
)

/** @stability unstable */
export const makeInMemoryAnalyticsService = Effect.gen(function* () {
  const eventsRef = yield* Ref.make<ReadonlyArray<BufferedAnalyticsEvent>>([])
  const recordedSurfacesRef = yield* Ref.make<ReadonlySet<string>>(new Set())
  const crypto = yield* SecureRandom.SecureRandom

  const record: AnalyticsService['Service']['record'] = (
    event,
    properties,
    options,
  ) =>
    Effect.gen(function* () {
      const uuid = yield* crypto.uuidV7()
      const now = yield* DateTime.now
      const entry: BufferedAnalyticsEvent = {
        uuid,
        event: sanitizeTelemetryString(event),
        properties: sanitizeTelemetryRecord(properties ?? {}),
        capturedAt: DateTime.formatIso(now),
        anonymous: options?.anonymous === true,
      }
      yield* Ref.update(eventsRef, (current) => {
        const appended = [...current, entry]
        if (appended.length > DEFAULT_MAX_BUFFERED_EVENTS) {
          return appended.slice(appended.length - DEFAULT_MAX_BUFFERED_EVENTS)
        }
        return appended
      })
      return true
    }).pipe(Effect.orElseSucceed(() => false))

  const service = AnalyticsService.of({
    record,
    flush: Effect.void,
    recordOrgSurfaces: (observations) =>
      Effect.forEach(
        observations,
        ({ organizationId, surface }) =>
          Ref.modify(recordedSurfacesRef, (seen) => {
            const key = `${organizationId}:${surface}`
            if (seen.has(key) || seen.size >= MAX_RECORDED_ORG_SURFACES) {
              return [false, seen] as const
            }
            const next = new Set(seen)
            next.add(key)
            return [true, next] as const
          }).pipe(
            Effect.flatMap((isNew) =>
              Match.value(isNew).pipe(
                Match.when(true, () =>
                  record('org.surface_observed', { organizationId, surface }),
                ),
                Match.when(false, () => Effect.void),
                Match.exhaustive,
              ),
            ),
          ),
        { concurrency: 1, discard: true },
      ),
  })

  return {
    layer: Layer.succeed(AnalyticsService, service),
    read: Ref.get(eventsRef),
  } as const
})
