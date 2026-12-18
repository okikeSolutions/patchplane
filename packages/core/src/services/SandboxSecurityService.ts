import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  SandboxSecurityError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  AttemptId,
  ChangeRequestKey,
  type OrganizationId,
  parseChangeRequestKey,
  type SandboxId,
} from '@patchplane/domain/ids'
import {
  detectForbiddenSandboxEnv,
  type EgressValidationContext,
  isConfirmedDeletedRawState,
  SANDBOX_MAX_TTL_SECONDS,
  type SandboxEgressPolicy,
  type SandboxOwnerLabels,
  type SandboxQuarantineRecord,
  type SandboxRecord,
  type SandboxRole,
  validateSandboxEgressPolicy,
} from '@patchplane/domain/sandbox'
import { recordSandboxLeakReconciled } from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { SandboxProviderPort } from '../ports/SandboxProviderPort.ts'
import { WorkflowQueueLedgerPort } from '../ports/WorkflowQueueLedgerPort.ts'

export interface SandboxSecurityPolicyConfigShape {
  readonly egressContext: EgressValidationContext
  readonly defaultTtlSeconds: number
}

export class SandboxSecurityPolicyConfig extends Context.Service<
  SandboxSecurityPolicyConfig,
  SandboxSecurityPolicyConfigShape
>()(
  '@patchplane/core/services/SandboxSecurityService/SandboxSecurityPolicyConfig',
) {}

const SandboxTtlSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(
    Schema.Int.check(
      Schema.isBetween({ minimum: 60, maximum: SANDBOX_MAX_TTL_SECONDS }),
    ),
  ),
)

const parseCsvHosts = (raw: string): ReadonlyArray<string> =>
  Arr.filter(Arr.map(Str.split(',')(raw), Str.trim), (h) => h.length > 0)

/**
 * Loads `SandboxSecurityPolicyConfig` via `effect/Config`, enforcing bounded
 * TTL (`60..3600s`) and explicit metering-gateway / control-plane hosts.
 */
export const SandboxSecurityPolicyConfigFromConfig: Layer.Layer<
  SandboxSecurityPolicyConfig,
  Config.ConfigError
> = Layer.effect(
  SandboxSecurityPolicyConfig,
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
    defaultTtlSeconds: Config.schema(
      SandboxTtlSchema,
      'PATCHPLANE_SANDBOX_DEFAULT_TTL_SECONDS',
    ).pipe(Config.withDefault(900)),
  }).pipe(
    Config.map((raw): SandboxSecurityPolicyConfigShape => ({
      egressContext: {
        meteringGatewayHost: Str.trim(raw.meteringGatewayHost),
        pinnedPackageMirrorHosts: parseCsvHosts(
          raw.pinnedPackageMirrorHostsRaw,
        ),
        controlPlaneHosts: parseCsvHosts(raw.controlPlaneHostsRaw),
      },
      defaultTtlSeconds: raw.defaultTtlSeconds,
    })),
  ),
)

export interface ProvisionSandboxInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly role: SandboxRole
  readonly ttlSeconds?: number
  readonly egressPolicy: SandboxEgressPolicy
  readonly env?: Readonly<Record<string, string>>
  /** Optional prior sandboxId being replaced; refuses reuse if quarantined. */
  readonly priorSandboxId?: SandboxId
}

export interface DestroyOrQuarantineInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly sandboxId: SandboxId
  /** Optional observed labels to assert owner-label integrity before delete. */
  readonly observedLabels?: Readonly<Record<string, string>>
}

export interface DestroyOrQuarantineResult {
  readonly status: 'confirmed_deleted' | 'quarantined'
  readonly confirmedState?: 'destroyed' | 'not_found'
  readonly quarantineRecord?: SandboxQuarantineRecord
}

export interface ReconcileLeaksResult {
  readonly scannedCount: number
  readonly skippedNonOwnerCount: number
  readonly destroyedIds: ReadonlyArray<SandboxId>
  readonly quarantinedIds: ReadonlyArray<SandboxId>
}

export interface SandboxSecurityServiceShape {
  readonly provisionIsolatedSandbox: (
    input: ProvisionSandboxInput,
  ) => Effect.Effect<
    SandboxRecord,
    SandboxSecurityError | StoragePersistenceError
  >

  readonly destroyOrQuarantine: (
    input: DestroyOrQuarantineInput,
  ) => Effect.Effect<
    DestroyOrQuarantineResult,
    SandboxSecurityError | StoragePersistenceError
  >

  readonly reconcileLeakedSandboxes: (input: {
    readonly organizationId: OrganizationId
    readonly activeAttemptIds: ReadonlySet<AttemptId>
  }) => Effect.Effect<
    ReconcileLeaksResult,
    SandboxSecurityError | StoragePersistenceError
  >
}

export class SandboxSecurityService extends Context.Service<
  SandboxSecurityService,
  SandboxSecurityServiceShape
>()('@patchplane/core/services/SandboxSecurityService') {}

const decodeChangeRequestKey = Schema.decodeUnknownOption(ChangeRequestKey)

const extractVerifiedOwnedLabels = (
  labels: Readonly<Record<string, string>>,
  organizationId: OrganizationId,
): Option.Option<{
  readonly attemptId: AttemptId
  readonly changeRequestKey: ChangeRequestKey
}> => {
  const ownerOk =
    labels['patchplane.owner'] === 'patchplane-v2' &&
    labels['patchplane.org_id'] === organizationId
  const rawAttempt = labels['patchplane.attempt_id']
  const rawCrKey = labels['patchplane.cr_key']
  if (!ownerOk || rawAttempt === undefined || rawAttempt.length === 0) {
    return Option.none()
  }
  return decodeChangeRequestKey(rawCrKey).pipe(
    Option.filter((key) =>
      Option.exists(
        parseChangeRequestKey(key),
        (parts) => parts.organizationId === organizationId,
      ),
    ),
    Option.map((changeRequestKey) => ({
      attemptId: AttemptId.make(rawAttempt),
      changeRequestKey,
    })),
  )
}

/**
 * Core hostile-execution sandbox policy guard & leak reconciler
 * (ADR 0011 §6 / ADR 0012 §3.3 / S-07, S-08).
 *
 * @stability unstable
 */
export const SandboxSecurityServiceLive = Layer.effect(
  SandboxSecurityService,
  Effect.gen(function* () {
    const provider = yield* SandboxProviderPort
    const ledger = yield* WorkflowQueueLedgerPort
    const policyConfig = yield* SandboxSecurityPolicyConfig

    const provisionIsolatedSandbox: SandboxSecurityServiceShape['provisionIsolatedSandbox'] =
      Effect.fn('SandboxSecurityService.provisionIsolatedSandbox')(
        function* (input) {
          const ttlSeconds = input.ttlSeconds ?? policyConfig.defaultTtlSeconds
          const env = input.env ?? {}

          if (input.priorSandboxId !== undefined) {
            const wasQuarantined = yield* ledger.isSandboxQuarantined({
              organizationId: input.organizationId,
              sandboxId: input.priorSandboxId,
            })
            if (wasQuarantined) {
              return yield* SandboxSecurityError.make({
                reason: 'quarantined_resource_reuse_forbidden',
                sandboxId: input.priorSandboxId,
              })
            }
          }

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

          const policyValidationError = Match.value({
            badTtl:
              !Number.isInteger(ttlSeconds) ||
              ttlSeconds <= 0 ||
              ttlSeconds > SANDBOX_MAX_TTL_SECONDS,
            roleMismatch: input.egressPolicy.role !== input.role,
            egressErr: validateSandboxEgressPolicy({
              policy: input.egressPolicy,
              context: policyConfig.egressContext,
            }),
            envErr: detectForbiddenSandboxEnv({
              env,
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
          if (Option.isSome(policyValidationError)) {
            return yield* policyValidationError.value
          }

          const labels: SandboxOwnerLabels = {
            'patchplane.owner': 'patchplane-v2',
            'patchplane.org_id': input.organizationId,
            'patchplane.cr_key': input.changeRequestKey,
            'patchplane.attempt_id': input.attemptId,
            'patchplane.role': input.role,
          }

          const created = yield* provider
            .createIsolatedSandbox({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              attemptId: input.attemptId,
              role: input.role,
              ttlSeconds,
              egressPolicy: input.egressPolicy,
              env,
              labels,
            })
            .pipe(
              withObservedSpan(
                'SandboxSecurityService.provisionIsolatedSandbox',
                {
                  organizationId: input.organizationId,
                  attemptId: input.attemptId,
                  role: input.role,
                },
              ),
            )

          // Belt-and-suspenders: reject if a provider ever silently returns a
          // previously quarantined sandboxId.
          const returnedQuarantined = yield* ledger.isSandboxQuarantined({
            organizationId: input.organizationId,
            sandboxId: created.sandboxId,
          })
          if (returnedQuarantined) {
            return yield* SandboxSecurityError.make({
              reason: 'quarantined_resource_reuse_forbidden',
              sandboxId: created.sandboxId,
            })
          }
          return created
        },
      )

    const destroyOrQuarantine: SandboxSecurityServiceShape['destroyOrQuarantine'] =
      Effect.fn('SandboxSecurityService.destroyOrQuarantine')(
        function* (input) {
          if (input.observedLabels !== undefined) {
            const verified = extractVerifiedOwnedLabels(
              input.observedLabels,
              input.organizationId,
            )
            if (Option.isNone(verified)) {
              return yield* SandboxSecurityError.make({
                reason: 'owner_label_mismatch',
                sandboxId: input.sandboxId,
              })
            }
          }

          const deleteOutcome = yield* provider
            .deleteAndConfirmRawState(input.sandboxId)
            .pipe(
              Effect.map((confirmed) => ({
                ok: true as const,
                confirmedState: confirmed.confirmedState,
              })),
              Effect.catchTag('SandboxSecurityError', (err) =>
                Effect.succeed({
                  ok: false as const,
                  error: err,
                }),
              ),
            )

          if (deleteOutcome.ok) {
            return {
              status: 'confirmed_deleted' as const,
              confirmedState: deleteOutcome.confirmedState,
            }
          }

          const observedState = yield* provider
            .readRawState(input.sandboxId)
            .pipe(
              Effect.catchTag('SandboxSecurityError', () =>
                Effect.succeed('error' as const),
              ),
            )

          if (isConfirmedDeletedRawState(observedState)) {
            const confirmedState = Match.value(observedState).pipe(
              Match.when('destroyed', () => 'destroyed' as const),
              Match.orElse(() => 'not_found' as const),
            )
            return {
              status: 'confirmed_deleted' as const,
              confirmedState,
            }
          }

          const nowMs = yield* Clock.currentTimeMillis
          const quarantineRecord: SandboxQuarantineRecord = {
            sandboxId: input.sandboxId,
            provider: provider.providerName,
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            attemptId: input.attemptId,
            lastObservedState: observedState,
            reason: deleteOutcome.error.reason,
            quarantinedAtMs: nowMs,
          }
          yield* ledger.recordSandboxQuarantine(quarantineRecord)
          yield* Effect.logWarning(
            'sandbox_quarantined_for_decision_inbox',
          ).pipe(
            Effect.annotateLogs({
              organizationId: input.organizationId,
              sandboxId: input.sandboxId,
              lastObservedState: observedState,
              reason: deleteOutcome.error.reason,
            }),
          )
          return {
            status: 'quarantined' as const,
            quarantineRecord,
          }
        },
      )

    const reconcileLeakedSandboxes: SandboxSecurityServiceShape['reconcileLeakedSandboxes'] =
      Effect.fn('SandboxSecurityService.reconcileLeakedSandboxes')(
        function* (input) {
          const listed = yield* provider.listByOwnerLabelsWithoutSnapshotFilter(
            {
              organizationId: input.organizationId,
            },
          )

          const itemOutcomes = yield* Effect.forEach(
            listed,
            (item) =>
              Effect.gen(function* () {
                const owned = extractVerifiedOwnedLabels(
                  item.labels,
                  input.organizationId,
                )
                if (Option.isNone(owned)) {
                  return { kind: 'foreign' as const, sandboxId: item.sandboxId }
                }
                const { attemptId, changeRequestKey } = owned.value
                const isActive = Arr.some(
                  Arr.fromIterable(input.activeAttemptIds),
                  (id) => id === attemptId,
                )
                if (isConfirmedDeletedRawState(item.rawState) || isActive) {
                  return { kind: 'skip' as const, sandboxId: item.sandboxId }
                }

                const result = yield* destroyOrQuarantine({
                  organizationId: input.organizationId,
                  changeRequestKey,
                  attemptId,
                  sandboxId: item.sandboxId,
                  observedLabels: item.labels,
                })
                return yield* Match.value(result.status).pipe(
                  Match.when('confirmed_deleted', () =>
                    recordSandboxLeakReconciled(provider.providerName).pipe(
                      Effect.as({
                        kind: 'destroyed' as const,
                        sandboxId: item.sandboxId,
                      }),
                    ),
                  ),
                  Match.when('quarantined', () =>
                    Effect.succeed({
                      kind: 'quarantined' as const,
                      sandboxId: item.sandboxId,
                    }),
                  ),
                  Match.exhaustive,
                )
              }),
            { concurrency: 1 },
          )

          return {
            scannedCount: listed.length,
            skippedNonOwnerCount: Arr.filter(
              itemOutcomes,
              (o) => o.kind === 'foreign',
            ).length,
            destroyedIds: Arr.map(
              Arr.filter(itemOutcomes, (o) => o.kind === 'destroyed'),
              (o) => o.sandboxId,
            ),
            quarantinedIds: Arr.map(
              Arr.filter(itemOutcomes, (o) => o.kind === 'quarantined'),
              (o) => o.sandboxId,
            ),
          }
        },
      )

    return {
      provisionIsolatedSandbox,
      destroyOrQuarantine,
      reconcileLeakedSandboxes,
    }
  }),
)
