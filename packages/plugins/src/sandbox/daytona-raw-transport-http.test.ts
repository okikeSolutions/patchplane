import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { SandboxId } from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  DaytonaHttpCredentialsConfig,
  DaytonaRawTransportLive,
} from './daytona-raw-transport-http.ts'
import { DaytonaRawTransport } from './daytona-sandbox-provider.ts'

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const decodeJsonRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

describe('DaytonaRawTransportLive Scenarios (ADR 0011 §6 / S-08)', () => {
  it.effect(
    'Given DaytonaRawTransportLive wired over @distilled.cloud/daytona, When it creates a sandbox, reads destroying and 404 states, executes a shell-quoted argv command, and lists sandboxes across pages, Then domainAllowList/ttlMinutes/public=false are sent, destroying is preserved, 404 maps to not_found, and snapshots filter is strictly omitted',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const captured = yield* given(
            'a capturing HttpClient emulating Daytona platform and toolbox endpoints',
            Effect.gen(function* () {
              const requests: Array<{
                readonly method: string
                readonly url: string
                readonly bodyText: string
              }> = []
              let stateCallCount = 0

              const createdJson = yield* encodeJson({
                id: 'sbx_live_1',
                organizationId: 'org_dtn',
                name: 'sbx_live_1',
                target: 'eu',
                state: 'started',
                user: 'daytona',
                public: false,
                networkBlockAll: false,
                cpu: 2,
                memory: 4,
                disk: 20,
                gpu: 0,
                labels: { 'patchplane.owner': 'patchplane-v2' },
                toolboxProxyUrl: 'https://toolbox.daytona.test/sbx_live_1',
                createdAt: '2026-12-18T00:00:00Z',
                updatedAt: '2026-12-18T00:00:00Z',
              })
              const destroyingJson = yield* encodeJson({
                id: 'sbx_live_1',
                organizationId: 'org_dtn',
                name: 'sbx_live_1',
                target: 'eu',
                state: 'destroying',
                user: 'daytona',
                public: false,
                networkBlockAll: true,
                cpu: 2,
                memory: 4,
                disk: 20,
                gpu: 0,
                labels: {},
                toolboxProxyUrl: 'https://toolbox.daytona.test/sbx_live_1',
              })
              const notFoundJson = yield* encodeJson({
                message: 'Sandbox not found',
              })
              const execJson = yield* encodeJson({
                exitCode: 0,
                result: 'ok-out',
              })
              const listJson = yield* encodeJson({
                items: [
                  {
                    id: 'sbx_live_1',
                    organizationId: 'org_dtn',
                    name: 'sbx_live_1',
                    target: 'eu',
                    state: 'started',
                    user: 'daytona',
                    public: false,
                    networkBlockAll: true,
                    cpu: 2,
                    memory: 4,
                    disk: 20,
                    gpu: 0,
                    labels: {
                      'patchplane.owner': 'patchplane-v2',
                    },
                    toolboxProxyUrl: 'https://toolbox.daytona.test/sbx_live_1',
                  },
                ],
                nextCursor: null,
              })

              const httpLayer = Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.sync(() => {
                    const bodyText = Match.value(request.body).pipe(
                      Match.tag('Uint8Array', (raw) =>
                        new TextDecoder().decode(raw.body),
                      ),
                      Match.orElse(() => ''),
                    )
                    requests.push({
                      method: request.method,
                      url: request.url,
                      bodyText,
                    })

                    const response = Match.value({
                      method: request.method,
                      url: request.url,
                    }).pipe(
                      Match.when(
                        ({ method, url }) =>
                          method === 'POST' &&
                          Str.endsWith('/api/sandbox')(url),
                        () =>
                          new Response(createdJson, {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                      Match.when(
                        ({ method, url }) =>
                          method === 'GET' &&
                          Str.includes('/api/sandbox/sbx_live_1')(url),
                        () => {
                          stateCallCount += 1
                          return Match.value(stateCallCount).pipe(
                            Match.when(
                              1,
                              () =>
                                new Response(destroyingJson, {
                                  status: 200,
                                  headers: {
                                    'content-type': 'application/json',
                                  },
                                }),
                            ),
                            Match.orElse(
                              () =>
                                new Response(notFoundJson, {
                                  status: 404,
                                  headers: {
                                    'content-type': 'application/json',
                                  },
                                }),
                            ),
                          )
                        },
                      ),
                      Match.when(
                        ({ method, url }) =>
                          method === 'POST' &&
                          Str.includes('/process/execute')(url),
                        () =>
                          new Response(execJson, {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                      Match.when(
                        ({ method, url }) =>
                          method === 'GET' && Str.includes('/api/sandbox')(url),
                        () =>
                          new Response(listJson, {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                      Match.orElse(
                        () =>
                          new Response('{}', {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                    )
                    return HttpClientResponse.fromWeb(request, response)
                  }),
                ),
              )

              const transportLayer = DaytonaRawTransportLive.pipe(
                Layer.provide(
                  Layer.succeed(DaytonaHttpCredentialsConfig, {
                    apiKey: Redacted.make('dtn_test_key'),
                    apiBaseUrl: 'https://daytona.test/api',
                    analyticsBaseUrl: 'https://analytics.daytona.test',
                    toolboxBaseUrl: 'https://toolbox.daytona.test/{sandboxId}',
                  }),
                ),
                Layer.provide(httpLayer),
              )

              return { requests, transportLayer }
            }),
          )

          const outcome = yield* when(
            'DaytonaRawTransportLive creates, polls states, executes a shell-quoted command, and lists sandboxes',
            Effect.gen(function* () {
              const services = yield* Layer.build(captured.transportLayer)
              const transport = Context.get(services, DaytonaRawTransport)

              const created = yield* transport.createSandbox({
                public: false,
                autoDeleteInterval: 0,
                autoStopInterval: 15,
                networkBlockAll: false,
                networkAllowList: 'meter.patchplane.dev',
                env: { PATCHPLANE_MODE: 'authoring' },
                labels: { 'patchplane.owner': 'patchplane-v2' },
              })

              const state1 = yield* transport.getSandboxRawState(
                SandboxId.make('sbx_live_1'),
              )
              const state2 = yield* transport.getSandboxRawState(
                SandboxId.make('sbx_live_1'),
              )

              const execRes = yield* transport.execCommand({
                sandboxId: SandboxId.make('sbx_live_1'),
                command: ['echo', "hello'; rm -rf /"],
                cwd: '/workspace',
                timeoutMs: 5_000,
              })

              const listed = yield* transport.listSandboxesAllSnapshots({
                labels: { 'patchplane.owner': 'patchplane-v2' },
                snapshots: undefined,
              })

              const createReq = Arr.findFirst(
                captured.requests,
                (r) =>
                  r.method === 'POST' && Str.endsWith('/api/sandbox')(r.url),
              )
              const execReq = Arr.findFirst(captured.requests, (r) =>
                Str.includes('/process/execute')(r.url),
              )
              const listReq = Arr.findFirst(
                captured.requests,
                (r) =>
                  r.method === 'GET' &&
                  Str.includes('/api/sandbox?')(r.url) &&
                  Str.includes('labels=')(r.url),
              )

              const createBody = yield* Option.match(createReq, {
                onNone: () => Effect.undefined,
                onSome: (req) => decodeJsonRecord(req.bodyText),
              })
              const execBody = yield* Option.match(execReq, {
                onNone: () => Effect.undefined,
                onSome: (req) => decodeJsonRecord(req.bodyText),
              })

              return {
                created,
                state1,
                state2,
                execRes,
                listed,
                createBody,
                execBody,
                listReq,
              }
            }).pipe(Effect.scoped),
          )

          yield* then(
            'wire payloads enforce public=false, autoDeleteInterval=0, domainAllowList, quoted argv, raw destroying/not_found states, and omit snapshots on list',
            Effect.sync(() => {
              expect(outcome.created.id).toBe('sbx_live_1')
              expect(outcome.state1).toBe('destroying')
              expect(outcome.state2).toBe('not_found')
              expect(outcome.execRes.exitCode).toBe(0)
              expect(outcome.execRes.stdout).toBe('ok-out')
              expect(outcome.listed.length).toBe(1)

              expect(outcome.createBody?.public).toBe(false)
              expect(outcome.createBody?.autoDeleteInterval).toBe(0)
              expect(outcome.createBody?.ttlMinutes).toBe(15)
              expect(outcome.createBody?.domainAllowList).toBe(
                'meter.patchplane.dev',
              )

              expect(outcome.execBody?.command).toBe(
                "'echo' 'hello'\\''; rm -rf /'",
              )

              expect(Option.isSome(outcome.listReq)).toBe(true)
              if (Option.isSome(outcome.listReq)) {
                expect(
                  Str.includes('snapshots=')(outcome.listReq.value.url),
                ).toBe(false)
              }
            }),
          )
        }),
      ),
  )
})
