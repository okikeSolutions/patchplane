import * as DaytonaCredentials from '@distilled.cloud/daytona/Credentials'
import * as DaytonaProcess from '@distilled.cloud/daytona/process'
import * as DaytonaSandbox from '@distilled.cloud/daytona/sandbox'
import * as DaytonaToolbox from '@distilled.cloud/daytona/Toolbox'
import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Rec from 'effect/Record'
import type * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { SandboxSecurityError } from '@patchplane/domain/errors'
import { withObservedSpan } from '@patchplane/observability/Observability'
import {
  DaytonaRawTransport,
  type DaytonaRawTransportShape,
} from './daytona-sandbox-provider.ts'

export interface DaytonaHttpCredentialsShape {
  readonly apiKey: Redacted.Redacted
  readonly apiBaseUrl: string
  readonly analyticsBaseUrl: string
  readonly toolboxBaseUrl: string
  readonly organizationId?: string
}

export class DaytonaHttpCredentialsConfig extends Context.Service<
  DaytonaHttpCredentialsConfig,
  DaytonaHttpCredentialsShape
>()(
  '@patchplane/plugins/sandbox/daytona-raw-transport-http/DaytonaHttpCredentialsConfig',
) {}

/**
 * Loads Daytona API credentials from `effect/Config` (`DAYTONA_API_KEY`
 * redacted + optional API/toolbox base URLs and organization ID).
 */
export const DaytonaHttpCredentialsFromConfig: Layer.Layer<
  DaytonaHttpCredentialsConfig,
  Config.ConfigError
> = Layer.effect(
  DaytonaHttpCredentialsConfig,
  Config.all({
    apiKey: Config.Redacted('DAYTONA_API_KEY'),
    apiBaseUrl: Config.NonEmptyString('DAYTONA_API_URL').pipe(
      Config.withDefault(DaytonaCredentials.DEFAULT_API_BASE_URL),
    ),
    analyticsBaseUrl: Config.NonEmptyString('DAYTONA_ANALYTICS_URL').pipe(
      Config.withDefault(DaytonaCredentials.DEFAULT_ANALYTICS_BASE_URL),
    ),
    toolboxBaseUrl: Config.NonEmptyString('DAYTONA_TOOLBOX_URL').pipe(
      Config.withDefault(DaytonaCredentials.DEFAULT_TOOLBOX_BASE_URL),
    ),
    organizationId: Config.option(Config.NonEmptyString('DAYTONA_ORG_ID')),
  }).pipe(
    Config.map((raw): DaytonaHttpCredentialsShape => {
      const optionalOrg = Option.match(raw.organizationId, {
        onNone: () => ({}),
        onSome: (organizationId) => ({ organizationId }),
      })
      return {
        apiKey: raw.apiKey,
        apiBaseUrl: Str.trim(raw.apiBaseUrl),
        analyticsBaseUrl: Str.trim(raw.analyticsBaseUrl),
        toolboxBaseUrl: Str.trim(raw.toolboxBaseUrl),
        ...optionalOrg,
      }
    }),
  ),
)

const encodeLabelsJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

const shellQuoteArg = (arg: string): string =>
  `'${Str.replace(/'/g, "'\\''")(arg)}'`

const buildShellCommand = (argv: readonly [string, ...Array<string>]): string =>
  Arr.join(Arr.map(argv, shellQuoteArg), ' ')

const normalizeLabelsMap = (
  labels: Readonly<Record<string, string | undefined>> | undefined,
): Readonly<Record<string, string>> => {
  if (labels === undefined) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Rec.toEntries(labels)) {
    if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

const mapDaytonaError = (detailPrefix: string) =>
  Effect.mapError((err: { readonly _tag: string }) =>
    SandboxSecurityError.make({
      reason: 'provider_unavailable',
      detail: `${detailPrefix}:${err._tag}`,
    }),
  )

const MAX_LIST_PAGES = 100

/**
 * Live Effect-native Daytona HTTP transport built directly on
 * `@distilled.cloud/daytona` (`sandbox`, `process`, `Toolbox`) — zero Promise
 * bridges, zero `@alchemy.run/ai` `AI.Sandboxes` imports (ADR 0011 §6 / S-08).
 *
 * - Maps domain allowlists onto Daytona's `domainAllowList` field when
 *   `networkBlockAll === false` and sets both `autoStopInterval` and
 *   `ttlMinutes` alongside `public: false` and `autoDeleteInterval: 0`.
 * - Preserves raw provider states verbatim in `getSandboxRawState` (mapping
 *   HTTP 404 `NotFound` to `'not_found'`, never collapsing `'destroying'`).
 * - Paginates `listSandboxes` strictly WITHOUT a `snapshots` filter so
 *   snapshot rotations never hide leaked sandboxes.
 *
 * @stability unstable
 */
export const DaytonaRawTransportLive: Layer.Layer<
  DaytonaRawTransport,
  never,
  DaytonaHttpCredentialsConfig | HttpClient.HttpClient
> = Layer.effect(
  DaytonaRawTransport,
  Effect.gen(function* () {
    const creds = yield* DaytonaHttpCredentialsConfig
    const httpClient = yield* HttpClient.HttpClient

    const makeVendorContext = (sandboxId?: string) => {
      const optionalOrg = Match.value(creds.organizationId).pipe(
        Match.when(Match.undefined, () => ({})),
        Match.orElse((organizationId) => ({ organizationId })),
      )
      const optionalSandbox = Match.value(sandboxId).pipe(
        Match.when(Match.undefined, () => ({})),
        Match.orElse((id) => ({ sandboxId: id })),
      )
      return Context.make(
        DaytonaCredentials.Credentials,
        Effect.succeed({
          apiKey: creds.apiKey,
          apiBaseUrl: creds.apiBaseUrl,
          analyticsBaseUrl: creds.analyticsBaseUrl,
          toolboxBaseUrl: creds.toolboxBaseUrl,
          ...optionalOrg,
          ...optionalSandbox,
        }),
      ).pipe(Context.add(HttpClient.HttpClient, httpClient))
    }

    const platformContext = makeVendorContext()

    const service: DaytonaRawTransportShape = {
      createSandbox: (request) => {
        const domainAllowListField = Match.value(request.networkBlockAll).pipe(
          Match.when(true, () => ({})),
          Match.when(false, () =>
            Match.value(request.networkAllowList).pipe(
              Match.when(Match.undefined, () => ({})),
              Match.orElse((domainAllowList) => ({ domainAllowList })),
            ),
          ),
          Match.exhaustive,
        )
        return DaytonaSandbox.createSandbox({
          public: false,
          autoDeleteInterval: 0,
          autoStopInterval: request.autoStopInterval,
          ttlMinutes: request.autoStopInterval,
          networkBlockAll: request.networkBlockAll,
          ...domainAllowListField,
          env: { ...request.env },
          labels: { ...request.labels },
        }).pipe(
          Effect.provide(platformContext),
          Effect.map((created) => ({
            id: created.id,
            state: created.state ?? 'creating',
            labels: normalizeLabelsMap(created.labels),
          })),
          mapDaytonaError('daytona_create'),
          withObservedSpan('DaytonaRawTransport.createSandbox'),
        )
      },

      getSandboxRawState: (sandboxId) =>
        DaytonaSandbox.getSandbox({
          sandboxIdOrName: String(sandboxId),
        }).pipe(
          Effect.provide(platformContext),
          Effect.map((sandbox) => sandbox.state ?? 'error'),
          Effect.catchTags({
            NotFound: () => Effect.succeed('not_found'),
            SandboxNotFound: () => Effect.succeed('not_found'),
          }),
          mapDaytonaError('daytona_get_state'),
          withObservedSpan('DaytonaRawTransport.getSandboxRawState', {
            sandboxId,
          }),
        ),

      execCommand: (input) =>
        Effect.gen(function* () {
          const startedAtMs = yield* Clock.currentTimeMillis
          const optionalCwd = Match.value(input.cwd).pipe(
            Match.when(Match.undefined, () => ({})),
            Match.orElse((cwd) => ({ cwd })),
          )
          const res = yield* DaytonaProcess.executeCommand({
            command: buildShellCommand(input.command),
            ...optionalCwd,
            timeout: Math.max(1, Math.ceil(input.timeoutMs / 1_000)),
          }).pipe(
            Effect.provide(makeVendorContext(String(input.sandboxId))),
            mapDaytonaError('daytona_exec'),
          )
          const endedAtMs = yield* Clock.currentTimeMillis
          return {
            exitCode: res.exitCode ?? 1,
            stdout: res.result,
            stderr: '',
            durationMs: Math.max(0, endedAtMs - startedAtMs),
          }
        }).pipe(
          withObservedSpan('DaytonaRawTransport.execCommand', {
            sandboxId: input.sandboxId,
          }),
        ),

      uploadFiles: (input) =>
        DaytonaToolbox.uploadFiles({
          files: Arr.map(input.files, (file) => ({
            path: file.path,
            content: file.content,
          })),
        }).pipe(
          Effect.provide(makeVendorContext(String(input.sandboxId))),
          Effect.asVoid,
          mapDaytonaError('daytona_upload_files'),
          withObservedSpan('DaytonaRawTransport.uploadFiles', {
            sandboxId: input.sandboxId,
          }),
        ),

      deleteSandbox: (sandboxId) =>
        DaytonaSandbox.deleteSandbox({
          sandboxIdOrName: String(sandboxId),
        }).pipe(
          Effect.provide(platformContext),
          Effect.asVoid,
          Effect.catchTags({
            NotFound: () => Effect.void,
            SandboxNotFound: () => Effect.void,
          }),
          mapDaytonaError('daytona_delete'),
          withObservedSpan('DaytonaRawTransport.deleteSandbox', {
            sandboxId,
          }),
        ),

      listSandboxesAllSnapshots: ({ labels }) =>
        Effect.gen(function* () {
          const labelsJson = yield* encodeLabelsJson({ ...labels }).pipe(
            Effect.mapError(() =>
              SandboxSecurityError.make({
                reason: 'provider_unavailable',
                detail: 'daytona_labels_encode',
              }),
            ),
          )
          const collected: Array<{
            readonly id: string
            readonly state: string
            readonly labels: Readonly<Record<string, string>>
          }> = []
          let cursor: string | undefined = undefined
          for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
            const cursorField: { readonly cursor?: string } = Match.value(
              cursor,
            ).pipe(
              Match.when(Match.undefined, () => ({})),
              Match.orElse((next) => ({ cursor: next })),
            )
            // S-08: strictly omit `snapshots` filter so rotated snapshots never hide leaks.
            const response: DaytonaSandbox.ListSandboxesResponse =
              yield* DaytonaSandbox.listSandboxes({
                labels: labelsJson,
                ...cursorField,
              }).pipe(
                Effect.provide(platformContext),
                mapDaytonaError('daytona_list'),
              )
            for (const item of response.items) {
              collected.push({
                id: item.id,
                state: item.state ?? 'error',
                labels: normalizeLabelsMap(item.labels),
              })
            }
            if (
              response.nextCursor === null ||
              response.nextCursor === undefined ||
              response.nextCursor === ''
            ) {
              break
            }
            cursor = response.nextCursor
          }
          return collected
        }).pipe(
          withObservedSpan('DaytonaRawTransport.listSandboxesAllSnapshots'),
        ),
    }

    return service
  }),
)
