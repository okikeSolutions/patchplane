import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  SandboxProviderPort,
  type SandboxProviderPortShape,
} from '@patchplane/core/ports/SandboxProviderPort'
import { SandboxSecurityError } from '@patchplane/domain/errors'
import { SandboxId } from '@patchplane/domain/ids'
import {
  detectForbiddenSandboxEnv,
  type EgressValidationContext,
  type HostScopedSecretPlaceholder,
  isConfirmedDeletedRawState,
  normalizeEgressHost,
  SANDBOX_MAX_TTL_SECONDS,
  SandboxRawState,
  type SandboxRecord,
  validateSandboxEgressPolicy,
} from '@patchplane/domain/sandbox'
import { withObservedSpan } from '@patchplane/observability/Observability'

/**
 * Low-level Daytona HTTP API transport contract mirroring
 * `@distilled.cloud/daytona/sandbox` / `@alchemy.run/daytona`'s `CreateSandbox`
 * binding (NEVER `@alchemy.run/ai` `AI.Sandboxes`).
 */
export interface DaytonaRawCreateRequest {
  readonly public: false
  readonly autoDeleteInterval: 0
  readonly autoStopInterval: number
  readonly networkBlockAll: boolean
  readonly networkAllowList?: string
  readonly hostScopedSecrets?: ReadonlyArray<HostScopedSecretPlaceholder>
  readonly env: Readonly<Record<string, string>>
  readonly labels: Readonly<Record<string, string>>
}

export interface DaytonaRawSandboxSummary {
  readonly id: string
  readonly state: string
  readonly labels: Readonly<Record<string, string>>
}

export interface DaytonaRawTransportShape {
  readonly createSandbox: (
    request: DaytonaRawCreateRequest,
  ) => Effect.Effect<DaytonaRawSandboxSummary, SandboxSecurityError>

  /**
   * Reads raw provider state directly from Daytona (`getSandbox`) WITHOUT
   * collapsing `'destroying'` into `undefined` (overriding
   * `@alchemy.run/daytona`'s `CreateSandboxHttp.get()`).
   */
  readonly getSandboxRawState: (
    sandboxId: SandboxId,
  ) => Effect.Effect<string, SandboxSecurityError>

  readonly execCommand: (input: {
    readonly sandboxId: SandboxId
    readonly command: readonly [string, ...Array<string>]
    readonly cwd?: string
    readonly timeoutMs: number
  }) => Effect.Effect<
    {
      readonly exitCode: number
      readonly stdout: string
      readonly stderr: string
      readonly durationMs: number
    },
    SandboxSecurityError
  >

  readonly uploadFiles: (input: {
    readonly sandboxId: SandboxId
    readonly files: ReadonlyArray<{
      readonly path: string
      readonly content: Uint8Array
    }>
  }) => Effect.Effect<void, SandboxSecurityError>

  readonly deleteSandbox: (
    sandboxId: SandboxId,
  ) => Effect.Effect<void, SandboxSecurityError>

  /**
   * Lists sandboxes by owner labels strictly WITHOUT a `snapshots` filter
   * (overriding `CreateSandboxHttp.list()`'s default `snapshots: [baseName]`).
   */
  readonly listSandboxesAllSnapshots: (input: {
    readonly labels: Readonly<Record<string, string>>
    readonly snapshots: undefined
  }) => Effect.Effect<
    ReadonlyArray<DaytonaRawSandboxSummary>,
    SandboxSecurityError
  >
}

export class DaytonaRawTransport extends Context.Service<
  DaytonaRawTransport,
  DaytonaRawTransportShape
>()(
  '@patchplane/plugins/sandbox/daytona-sandbox-provider/DaytonaRawTransport',
) {}

export interface DaytonaProviderConfigShape {
  readonly egressContext: EgressValidationContext
  readonly deletionReadbackPolls: number
  readonly deletionPollIntervalMs?: number
}

export class DaytonaProviderConfig extends Context.Service<
  DaytonaProviderConfig,
  DaytonaProviderConfigShape
>()(
  '@patchplane/plugins/sandbox/daytona-sandbox-provider/DaytonaProviderConfig',
) {}

const decodeRawState = Schema.decodeUnknownOption(SandboxRawState)
const decodeSandboxId = Schema.decodeUnknownEffect(SandboxId)

const normalizeRawState = (raw: string): SandboxRawState =>
  Option.getOrElse(
    decodeRawState(Str.toLowerCase(Str.trim(raw))),
    () => 'error' as const,
  )

/**
 * Hardened Daytona adapter implementing `SandboxProviderPort` (ADR 0011 §6 / S-08):
 * - Independently enforces role-to-egress matching, fail-closed egress, forbidden
 *   env credential blocking, owner-label integrity, `public: false`,
 *   `autoDeleteInterval: 0`, and hard TTL directly at the plugin boundary.
 * - Decodes untrusted provider sandbox IDs through `Schema.decodeUnknownEffect`.
 * - Confirms deletion strictly by polling raw provider state with backoff
 *   (`'destroyed'` or `'not_found'`), refusing to treat `'destroying'` as deleted.
 * - Reconciles leaks with `snapshots: undefined` so snapshot rotations never
 *   hide leaked sandboxes.
 *
 * @stability unstable
 */
export const DaytonaSandboxProviderLive = Layer.effect(
  SandboxProviderPort,
  Effect.gen(function* () {
    const transport = yield* DaytonaRawTransport
    const config = yield* DaytonaProviderConfig

    const readRawState: SandboxProviderPortShape['readRawState'] = (
      sandboxId,
    ) =>
      transport.getSandboxRawState(sandboxId).pipe(
        Effect.map(normalizeRawState),
        withObservedSpan('DaytonaSandboxProvider.readRawState', {
          sandboxId,
        }),
      )

    const service: SandboxProviderPortShape = {
      providerName: 'daytona',

      createIsolatedSandbox: Effect.fn(
        'DaytonaSandboxProvider.createIsolatedSandbox',
      )(function* (input) {
        const allowedPlaceholders = Match.value(
          input.egressPolicy.externalProviderException?.hostScopedSecret,
        ).pipe(
          Match.when(Match.undefined, () => new Map<string, string>()),
          Match.orElse(
            (secret) =>
              new Map<string, string>([
                [secret.envVarName, secret.placeholderRef],
              ]),
          ),
        )

        const boundaryFailure = Match.value({
          badTtl:
            !Number.isInteger(input.ttlSeconds) ||
            input.ttlSeconds <= 0 ||
            input.ttlSeconds > SANDBOX_MAX_TTL_SECONDS,
          roleMismatch: input.egressPolicy.role !== input.role,
          labelMismatch:
            input.labels['patchplane.owner'] !== 'patchplane-v2' ||
            input.labels['patchplane.org_id'] !== input.organizationId ||
            input.labels['patchplane.cr_key'] !== input.changeRequestKey ||
            input.labels['patchplane.attempt_id'] !== input.attemptId ||
            input.labels['patchplane.role'] !== input.role,
          egressErr: validateSandboxEgressPolicy({
            policy: input.egressPolicy,
            context: config.egressContext,
          }),
          envErr: detectForbiddenSandboxEnv({
            env: input.env,
            allowedPlaceholders,
          }),
        }).pipe(
          Match.when({ badTtl: true }, () =>
            Option.some(
              SandboxSecurityError.make({
                reason: 'invalid_ttl_or_autodelete',
              }),
            ),
          ),
          Match.when({ roleMismatch: true }, () =>
            Option.some(
              SandboxSecurityError.make({
                reason: 'egress_host_forbidden',
                detail: 'egress_role_mismatch',
              }),
            ),
          ),
          Match.when({ labelMismatch: true }, () =>
            Option.some(
              SandboxSecurityError.make({
                reason: 'owner_label_mismatch',
              }),
            ),
          ),
          Match.when(
            ({ egressErr }) => Option.isSome(egressErr),
            ({ egressErr }) => egressErr,
          ),
          Match.when(
            ({ envErr }) => Option.isSome(envErr),
            ({ envErr }) => envErr,
          ),
          Match.orElse(() => Option.none<SandboxSecurityError>()),
        )
        if (Option.isSome(boundaryFailure)) {
          return yield* boundaryFailure.value
        }

        const networkBlockAll = input.egressPolicy.mode === 'block_all'
        const normalizedAllowedHosts = Arr.map(
          input.egressPolicy.allowedHosts,
          normalizeEgressHost,
        )
        const allowListHeader = Match.value(networkBlockAll).pipe(
          Match.when(true, () => ({})),
          Match.when(false, () => ({
            networkAllowList: Arr.join(normalizedAllowedHosts, ','),
          })),
          Match.exhaustive,
        )
        const hostScopedSecretsField = Match.value(
          input.egressPolicy.externalProviderException?.hostScopedSecret,
        ).pipe(
          Match.when(Match.undefined, () => ({})),
          Match.orElse((secret) => ({ hostScopedSecrets: [secret] })),
        )

        const created = yield* transport.createSandbox({
          public: false,
          autoDeleteInterval: 0,
          autoStopInterval: Math.max(1, Math.ceil(input.ttlSeconds / 60)),
          networkBlockAll,
          ...allowListHeader,
          ...hostScopedSecretsField,
          env: input.env,
          labels: input.labels,
        })

        const sandboxId = yield* decodeSandboxId(created.id).pipe(
          Effect.mapError(() =>
            SandboxSecurityError.make({
              reason: 'provider_unavailable',
              detail: 'invalid_provider_sandbox_id',
            }),
          ),
        )

        const nowMs = yield* Clock.currentTimeMillis
        const record: SandboxRecord = {
          sandboxId,
          provider: 'daytona',
          organizationId: input.organizationId,
          changeRequestKey: input.changeRequestKey,
          attemptId: input.attemptId,
          role: input.role,
          rawState: normalizeRawState(created.state),
          publicAccess: false,
          ttlSeconds: input.ttlSeconds,
          autoDeleteInterval: 0,
          networkBlockAll,
          labels: input.labels,
          createdAtMs: nowMs,
        }
        return record
      }),

      exec: (input) =>
        transport.execCommand(input).pipe(
          withObservedSpan('DaytonaSandboxProvider.exec', {
            sandboxId: input.sandboxId,
          }),
        ),

      writeFiles: (input) =>
        transport.uploadFiles(input).pipe(
          withObservedSpan('DaytonaSandboxProvider.writeFiles', {
            sandboxId: input.sandboxId,
          }),
        ),

      readRawState,

      deleteAndConfirmRawState: Effect.fn(
        'DaytonaSandboxProvider.deleteAndConfirmRawState',
      )(function* (sandboxId) {
        yield* transport.deleteSandbox(sandboxId)
        const maxPolls = Math.max(1, config.deletionReadbackPolls)
        const pollIntervalMs = Math.max(0, config.deletionPollIntervalMs ?? 250)
        let lastState: SandboxRawState = 'destroying'
        for (let attempt = 0; attempt < maxPolls; attempt += 1) {
          if (attempt > 0 && pollIntervalMs > 0) {
            yield* Effect.sleep(Duration.millis(pollIntervalMs))
          }
          lastState = yield* readRawState(sandboxId)
          if (isConfirmedDeletedRawState(lastState)) {
            const confirmedState = Match.value(lastState).pipe(
              Match.when('destroyed', () => 'destroyed' as const),
              Match.orElse(() => 'not_found' as const),
            )
            return { confirmedState }
          }
        }
        return yield* SandboxSecurityError.make({
          reason: 'deletion_unconfirmed',
          sandboxId,
          detail: lastState,
        })
      }),

      listByOwnerLabelsWithoutSnapshotFilter: ({ organizationId }) =>
        transport
          .listSandboxesAllSnapshots({
            labels: {
              'patchplane.owner': 'patchplane-v2',
              'patchplane.org_id': organizationId,
            },
            snapshots: undefined,
          })
          .pipe(
            Effect.flatMap((items) =>
              Effect.forEach(
                items,
                (item) =>
                  decodeSandboxId(item.id).pipe(
                    Effect.mapBoth({
                      onSuccess: (sandboxId) => ({
                        sandboxId,
                        provider: 'daytona',
                        rawState: normalizeRawState(item.state),
                        labels: item.labels,
                      }),
                      onFailure: () =>
                        SandboxSecurityError.make({
                          reason: 'provider_unavailable',
                          detail: 'invalid_provider_sandbox_id',
                        }),
                    }),
                  ),
                { concurrency: 1 },
              ),
            ),
            withObservedSpan(
              'DaytonaSandboxProvider.listByOwnerLabelsWithoutSnapshotFilter',
              { organizationId },
            ),
          ),
    }

    return service
  }),
)

const parseCsvHosts = (raw: string): ReadonlyArray<string> =>
  Arr.filter(Arr.map(Str.split(',')(raw), Str.trim), (host) => host.length > 0)

const DeletionPollsSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  ),
)

const DeletionPollIntervalSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 })),
  ),
)

/**
 * Loads `DaytonaProviderConfig` from the active `effect/ConfigProvider`,
 * sharing Patchplane's egress host keys and bounding deletion readback polling.
 */
export const DaytonaProviderConfigFromConfig: Layer.Layer<
  DaytonaProviderConfig,
  Config.ConfigError
> = Layer.effect(
  DaytonaProviderConfig,
  Config.all({
    meteringGatewayHost: Config.NonEmptyString(
      'PATCHPLANE_METERING_GATEWAY_HOST',
    ),
    pinnedPackageMirrorHostsRaw: Config.String(
      'PATCHPLANE_PINNED_PACKAGE_MIRROR_HOSTS',
    ).pipe(Config.withDefault('registry.npmjs.org')),
    controlPlaneHostsRaw: Config.NonEmptyString(
      'PATCHPLANE_CONTROL_PLANE_HOSTS',
    ),
    deletionReadbackPolls: Config.schema(
      DeletionPollsSchema,
      'PATCHPLANE_DAYTONA_DELETION_READBACK_POLLS',
    ).pipe(Config.withDefault(5)),
    deletionPollIntervalMs: Config.schema(
      DeletionPollIntervalSchema,
      'PATCHPLANE_DAYTONA_DELETION_POLL_INTERVAL_MS',
    ).pipe(Config.withDefault(250)),
  }).pipe(
    Config.map((raw): DaytonaProviderConfigShape => ({
      egressContext: {
        meteringGatewayHost: Str.trim(raw.meteringGatewayHost),
        pinnedPackageMirrorHosts: parseCsvHosts(
          raw.pinnedPackageMirrorHostsRaw,
        ),
        controlPlaneHosts: parseCsvHosts(raw.controlPlaneHostsRaw),
      },
      deletionReadbackPolls: raw.deletionReadbackPolls,
      deletionPollIntervalMs: raw.deletionPollIntervalMs,
    })),
  ),
)
