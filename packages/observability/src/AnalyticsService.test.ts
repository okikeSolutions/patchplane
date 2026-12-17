import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import { OrganizationId } from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  AnalyticsConfig,
  type AnalyticsConfigShape,
  AnalyticsService,
  AnalyticsServiceLongLivedLayer,
  AnalyticsServiceRequestScopedLayer,
  defaultAnalyticsConfig,
} from './AnalyticsService.ts'
import {
  REDACTED_PLACEHOLDER,
  scanSerializedTelemetryForSecrets,
} from './Redaction.ts'

const BatchWireSchema = Schema.Struct({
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
const decodeBatchWire = Schema.decodeUnknownEffect(
  Schema.fromJsonString(BatchWireSchema),
)

const makeFakeHttpClient = (
  statusQueue: Array<number>,
  capturedBodies: Array<string>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body = Match.value(request.body).pipe(
          Match.tag('Uint8Array', (raw) => new TextDecoder().decode(raw.body)),
          Match.orElse(() => ''),
        )
        capturedBodies.push(body)
        const status = statusQueue.shift() ?? 200
        const responseBody = Match.value(status).pipe(
          Match.when(200, () => '{"status":1}'),
          Match.orElse(() => 'error'),
        )
        return HttpClientResponse.fromWeb(
          request,
          new Response(responseBody, { status }),
        )
      }),
    ),
  )

const makeTestLayer = (
  configOverrides: Partial<AnalyticsConfigShape>,
  statusQueue: Array<number>,
  capturedBodies: Array<string>,
  mode: 'request-scoped' | 'long-lived' = 'request-scoped',
) => {
  const config = defaultAnalyticsConfig({
    ingestHost: 'https://ingest.patchplane.test',
    ingestKey: Redacted.make('test-ingest-key-not-a-secret'),
    distinctId: 'install-test-1',
    enabled: Option.some(true),
    flushBatchSize: 20,
    maxBufferedEvents: 100,
    flushIntervalMs: 60_000,
    ...configOverrides,
  })
  const baseDeps = Layer.mergeAll(
    Layer.succeed(AnalyticsConfig, config),
    makeFakeHttpClient(statusQueue, capturedBodies),
    SecureRandom.layerWebCrypto,
  )
  const serviceLayer = Match.value(mode).pipe(
    Match.when('long-lived', () => AnalyticsServiceLongLivedLayer),
    Match.when('request-scoped', () => AnalyticsServiceRequestScopedLayer),
    Match.exhaustive,
  )
  return Layer.provide(serviceLayer, baseDeps)
}

const runWithLayer = <A, E, R>(
  layer: Layer.Layer<R>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E> =>
  layer.pipe(
    Layer.build,
    Effect.flatMap((services) => Effect.provide(effect, services)),
    Effect.scoped,
  )

const RejectedHttpStatus = Schema.Literals([400, 401, 413])
const OptOutKind = Schema.Literals(['ci', 'do_not_track', 'policy_denied'])
const EventPrefix = Schema.String.check(Schema.isPattern(/^[a-z]{3,10}$/))

describe('Bounded AnalyticsService Properties & Scenarios (ADR 0013)', () => {
  it.effect.prop(
    'ring buffer keeps only the newest maxBufferedEvents events and preserves exact UUIDv7s across transient 503 retries',
    {
      prefix: EventPrefix,
      capacity: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
      overflowCount: Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: 4 }),
      ),
    },
    ({ prefix, capacity, overflowCount }) =>
      Effect.gen(function* () {
        const total = capacity + overflowCount
        const captured: Array<string> = []
        const layer = makeTestLayer(
          { maxBufferedEvents: capacity, flushBatchSize: capacity },
          [503, 200],
          captured,
        )

        yield* runWithLayer(
          layer,
          Effect.gen(function* () {
            const analytics = yield* AnalyticsService
            for (let i = 0; i < total; i += 1) {
              yield* analytics.record(`${prefix}.${i}`)
            }
            yield* analytics.flush
            yield* analytics.flush
          }),
        )

        expect(captured.length).toBe(2)
        const first = yield* decodeBatchWire(captured[0] ?? '')
        const second = yield* decodeBatchWire(captured[1] ?? '')

        const expectedNames: Array<string> = []
        for (let i = overflowCount; i < total; i += 1) {
          expectedNames.push(`${prefix}.${i}`)
        }

        expect(Arr.map(first.batch, (e) => e.event)).toEqual(expectedNames)
        expect(Arr.map(second.batch, (e) => e.uuid)).toEqual(
          Arr.map(first.batch, (e) => e.uuid),
        )
        const uniqueUuids = new Set(Arr.map(first.batch, (e) => e.uuid))
        expect(uniqueUuids.size).toBe(capacity)
      }),
    { arbitrary: { runs: 25 } },
  )

  it.effect.prop(
    'immediately drops any batch rejected with HTTP 400, 401, or 413 without retrying on subsequent flushes',
    {
      rejectedStatus: RejectedHttpStatus,
      eventName: EventPrefix,
    },
    ({ rejectedStatus, eventName }) =>
      Effect.gen(function* () {
        const captured: Array<string> = []
        const layer = makeTestLayer({}, [rejectedStatus, 200], captured)

        yield* runWithLayer(
          layer,
          Effect.gen(function* () {
            const analytics = yield* AnalyticsService
            yield* analytics.record(`evt.${eventName}`)
            yield* analytics.flush
            yield* analytics.flush
          }),
        )

        expect(captured.length).toBe(1)
      }),
    { arbitrary: { runs: 15 } },
  )

  it.effect.prop(
    'suppresses all telemetry under CI, DO_NOT_TRACK, or org policyDenied regardless of explicit enabled opt-in',
    {
      optOut: OptOutKind,
      eventName: EventPrefix,
    },
    ({ optOut, eventName }) =>
      Effect.gen(function* () {
        const captured: Array<string> = []
        const overrides: Partial<AnalyticsConfigShape> = Match.value(
          optOut,
        ).pipe(
          Match.when('ci', () => ({
            enabled: Option.some(true),
            environment: { CI: 'true' },
          })),
          Match.when('do_not_track', () => ({
            enabled: Option.some(true),
            environment: { DO_NOT_TRACK: '1' },
          })),
          Match.when('policy_denied', () => ({
            enabled: Option.some(true),
            policyDenied: true,
          })),
          Match.exhaustive,
        )
        const layer = makeTestLayer(overrides, [200], captured)

        const queued = yield* runWithLayer(
          layer,
          Effect.flatMap(AnalyticsService, (svc) =>
            svc.record(`suppressed.${eventName}`),
          ),
        )

        expect(queued).toBe(false)
        expect(captured.length).toBe(0)
      }),
    { arbitrary: { runs: 15 } },
  )

  it.effect(
    'Given a request-scoped Workers AnalyticsService with safe and sensitive properties, When an event is recorded and flushed explicitly, Then one sanitized UUIDv7 batch is delivered and passes the secret scanner',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const ctx = yield* given(
            'a request-scoped AnalyticsService wired to a capturing fake HTTP ingest',
            Effect.sync(() => {
              const captured: Array<string> = []
              const layer = makeTestLayer({}, [200], captured, 'request-scoped')
              return { captured, layer }
            }),
          )

          const queued = yield* when(
            'a verification attempt event with sensitive headers is recorded and flushed',
            runWithLayer(
              ctx.layer,
              Effect.gen(function* () {
                const analytics = yield* AnalyticsService
                const accepted = yield* analytics.record(
                  'verification.attempt.completed',
                  {
                    outcome: 'passed',
                    authorization: 'Bearer secret_analytics_token_12345',
                    'mcp.session.id': 'sess_raw_should_redact',
                  },
                )
                yield* analytics.flush
                return accepted
              }),
            ),
          )

          yield* then(
            'the event is queued, delivered once with UUIDv7, redacted, and passes the secret scanner',
            Effect.gen(function* () {
              expect(queued).toBe(true)
              expect(ctx.captured.length).toBe(1)
              const rawWire = ctx.captured[0] ?? ''
              yield* scanSerializedTelemetryForSecrets(
                rawWire,
                'analytics-batch',
              )

              const decoded = yield* decodeBatchWire(rawWire)
              expect(decoded.batch.length).toBe(1)
              const first = decoded.batch[0]
              expect(first?.uuid).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
              )
              expect(first?.properties.outcome).toBe('passed')
              expect(first?.properties.authorization).toBe(REDACTED_PLACEHOLDER)
              expect(first?.properties['mcp.session.id']).toBe(
                REDACTED_PLACEHOLDER,
              )
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given a long-lived host AnalyticsService inside a managed scope, When duplicate org-surface observations arrive and the scope closes, Then observations are deduplicated and flushed on finalization',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const ctx = yield* given(
            'a long-lived AnalyticsService with a 60s flush interval and a capturing HTTP fake',
            Effect.gen(function* () {
              const captured: Array<string> = []
              const orgA = OrganizationId.make('org_alpha')
              const sentCount = yield* Ref.make(0)
              const layer = makeTestLayer({}, [200], captured, 'long-lived')
              return { captured, orgA, sentCount, layer }
            }),
          )

          yield* when(
            'duplicate (org, surface) pairs are observed and the managed scope finalizes',
            runWithLayer(
              ctx.layer,
              Effect.gen(function* () {
                const analytics = yield* AnalyticsService
                yield* analytics.recordOrgSurfaces([
                  { organizationId: ctx.orgA, surface: 'mcp' },
                  { organizationId: ctx.orgA, surface: 'mcp' },
                  { organizationId: ctx.orgA, surface: 'web_inbox' },
                ])
                yield* Ref.set(ctx.sentCount, ctx.captured.length)
              }),
            ),
          )

          yield* then(
            'nothing was flushed mid-scope, and scope finalization flushes exactly 2 deduplicated observations',
            Effect.gen(function* () {
              const countBeforeClose = yield* Ref.get(ctx.sentCount)
              expect(countBeforeClose).toBe(0)
              expect(ctx.captured.length).toBe(1)
              const decoded = yield* decodeBatchWire(ctx.captured[0] ?? '')
              expect(decoded.batch.length).toBe(2)
            }),
          )
        }),
      ),
  )
})
