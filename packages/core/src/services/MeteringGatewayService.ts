import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Num from 'effect/Number'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  bytesToHex,
  constantTimeEqual,
  sha256Hex,
} from '@patchplane/domain/authority'
import {
  type BudgetPolicy,
  DEFAULT_BUDGET_POLICY,
} from '@patchplane/domain/budget'
import {
  type BudgetDeniedError,
  MeteringGatewayError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  type AttemptId,
  type BudgetReservationId,
  type ChangeRequestKey,
  type InstallationId,
  type OrganizationId,
  type UserId,
  VirtualKeyId,
} from '@patchplane/domain/ids'
import {
  DEFAULT_METERING_GATEWAY_POLICY,
  type MeteringGatewayPolicy,
  type MeteringModelCallOutcome,
  type MeteringVirtualKeyRecord,
} from '@patchplane/domain/metering'
import { withObservedSpan } from '@patchplane/observability/Observability'
import {
  MeteringStateStore,
  MeteringUpstreamPort,
} from '../ports/MeteringGatewayPort.ts'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import {
  reserveVerificationBudget,
  settleVerificationBudget,
} from './BudgetLedgerService.ts'

export interface IssuedVirtualKey {
  readonly record: MeteringVirtualKeyRecord
  /** CSPRNG 256-bit bearer secret wrapped strictly in `Redacted` (S-20 / ADR 0012 §3.6). */
  readonly secret: Redacted.Redacted
}

export interface ExecuteMeteredCallInput {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly virtualKeyId: VirtualKeyId
  readonly presentedSecret: Redacted.Redacted
  readonly kind?: 'llm_derivation' | 'llm_adaptation'
  readonly model: string
  readonly promptDigest: string
  readonly worstCaseMicroCents: number
  readonly policy?: BudgetPolicy
}

export interface ExecuteMeteredCallResult {
  readonly reservationId: BudgetReservationId
  readonly outcome: MeteringModelCallOutcome
  readonly settledMicroCents: number
  readonly outputSummaryDigest: string
}

export interface AuthorizeMcpStopInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly actorUserId: UserId
  readonly callerSessionId: string
  readonly implementingSessionId?: string
}

export interface MeteringGatewayServiceShape {
  readonly issueAttemptVirtualKey: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly attemptId: AttemptId
    readonly ttlMs?: number
  }) => Effect.Effect<IssuedVirtualKey, StoragePersistenceError>

  readonly revokeAttemptVirtualKeys: (input: {
    readonly organizationId: OrganizationId
    readonly attemptId: AttemptId
  }) => Effect.Effect<number, StoragePersistenceError>

  /**
   * Executes an interrupt-safe reserve-then-settle metered model call (ADR 0012 §3.2):
   * - Validates attempt-scoped virtual key in constant time (secret hash checked FIRST
   *   so unauthenticated callers cannot probe key lifecycle).
   * - Reserves worst-case spend atomically via `BudgetLedgerService`; revokes attempt
   *   virtual keys immediately on `BudgetDeniedError`.
   * - On `'completed'` or `'cancelled_confirmed'`, settles at confirmed actual spend.
   * - On `'cancelled_unconfirmed'`, upstream error, fiber interruption (`Stop`), or defect,
   *   settles at full worst-case reserve (NEVER leaking or blindly releasing reserves).
   */
  readonly executeMeteredModelCall: (
    input: ExecuteMeteredCallInput,
  ) => Effect.Effect<
    ExecuteMeteredCallResult,
    MeteringGatewayError | BudgetDeniedError | StoragePersistenceError
  >

  /**
   * Enforces MCP `Stop` anti-starvation controls (ADR 0012 §3.5):
   * - Trims session identifiers and rejects empty or conflicted implementing sessions.
   * - Enforces per-change-request sliding-window rate limits without polluting the
   *   window with rejected spam, and logs an audited decision event.
   */
  readonly authorizeMcpStop: (
    input: AuthorizeMcpStopInput,
  ) => Effect.Effect<
    { readonly allowed: true; readonly requestsInWindow: number },
    MeteringGatewayError | StoragePersistenceError
  >
}

export class MeteringGatewayService extends Context.Service<
  MeteringGatewayService,
  MeteringGatewayServiceShape
>()('@patchplane/core/services/MeteringGatewayService') {}

export class MeteringGatewayPolicyConfig extends Context.Service<
  MeteringGatewayPolicyConfig,
  MeteringGatewayPolicy
>()(
  '@patchplane/core/services/MeteringGatewayService/MeteringGatewayPolicyConfig',
) {}

const PositiveMeteringIntSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(Schema.Int.check(Schema.isGreaterThan(0))),
)

/**
 * Loads `MeteringGatewayPolicyConfig` via `effect/Config` with safe V2 defaults
 * (ADR 0012 §3.2, §3.5).
 */
export const MeteringGatewayPolicyConfigFromConfig: Layer.Layer<
  MeteringGatewayPolicyConfig,
  Config.ConfigError
> = Layer.effect(
  MeteringGatewayPolicyConfig,
  Config.all({
    gatewayHost: Config.NonEmptyString('PATCHPLANE_METERING_GATEWAY_HOST').pipe(
      Config.withDefault(DEFAULT_METERING_GATEWAY_POLICY.gatewayHost),
    ),
    virtualKeyMaxTtlMs: Config.schema(
      PositiveMeteringIntSchema,
      'PATCHPLANE_VIRTUAL_KEY_MAX_TTL_MS',
    ).pipe(
      Config.withDefault(DEFAULT_METERING_GATEWAY_POLICY.virtualKeyMaxTtlMs),
    ),
    mcpStopMaxRequestsPerWindow: Config.schema(
      PositiveMeteringIntSchema,
      'PATCHPLANE_MCP_STOP_MAX_REQUESTS',
    ).pipe(
      Config.withDefault(
        DEFAULT_METERING_GATEWAY_POLICY.mcpStopMaxRequestsPerWindow,
      ),
    ),
    mcpStopWindowMs: Config.schema(
      PositiveMeteringIntSchema,
      'PATCHPLANE_MCP_STOP_WINDOW_MS',
    ).pipe(Config.withDefault(DEFAULT_METERING_GATEWAY_POLICY.mcpStopWindowMs)),
  }),
)

/**
 * Trusted attempt-scoped virtual key & reserve-then-settle metering gateway
 * (ADR 0012 §3.2, §3.5).
 *
 * @stability unstable
 */
export const MeteringGatewayServiceLive = Layer.effect(
  MeteringGatewayService,
  Effect.gen(function* () {
    const store = yield* MeteringStateStore
    const upstream = yield* MeteringUpstreamPort
    const verifierLedger = yield* VerifierLedgerStore
    const random = yield* SecureRandom.SecureRandom
    const gatewayPolicy = yield* Effect.serviceOption(
      MeteringGatewayPolicyConfig,
    ).pipe(Effect.map(Option.getOrElse(() => DEFAULT_METERING_GATEWAY_POLICY)))

    const issueAttemptVirtualKey: MeteringGatewayServiceShape['issueAttemptVirtualKey'] =
      Effect.fn('MeteringGatewayService.issueAttemptVirtualKey')(
        function* (input) {
          const nowMs = yield* Clock.currentTimeMillis
          const rawId = yield* random.uuidV7()
          const entropyBytes = yield* random.randomBytes(32)
          const requestedTtl = input.ttlMs ?? gatewayPolicy.virtualKeyMaxTtlMs
          const clampedTtl = Num.clamp({
            minimum: 1,
            maximum: gatewayPolicy.virtualKeyMaxTtlMs,
          })(requestedTtl)
          const virtualKeyId = VirtualKeyId.make(`vk_${rawId}`)
          const secretValue = `pp_vk_${bytesToHex(entropyBytes)}`
          const record: MeteringVirtualKeyRecord = {
            virtualKeyId,
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            attemptId: input.attemptId,
            issuedAtMs: nowMs,
            expiresAtMs: nowMs + clampedTtl,
          }
          yield* store.saveVirtualKey({
            record,
            secretHash: sha256Hex(secretValue),
          })
          return {
            record,
            secret: Redacted.make(secretValue),
          }
        },
      )

    const revokeAttemptVirtualKeys: MeteringGatewayServiceShape['revokeAttemptVirtualKeys'] =
      Effect.fn('MeteringGatewayService.revokeAttemptVirtualKeys')(
        function* (input) {
          const nowMs = yield* Clock.currentTimeMillis
          return yield* store.revokeVirtualKeysForAttempt({
            organizationId: input.organizationId,
            attemptId: input.attemptId,
            revokedAtMs: nowMs,
          })
        },
      )

    const executeMeteredModelCall: MeteringGatewayServiceShape['executeMeteredModelCall'] =
      Effect.fn('MeteringGatewayService.executeMeteredModelCall')(
        function* (input) {
          const nowMs = yield* Clock.currentTimeMillis
          const stored = yield* store
            .getVirtualKey({
              organizationId: input.organizationId,
              virtualKeyId: input.virtualKeyId,
            })
            .pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      MeteringGatewayError.make({
                        reason: 'virtual_key_not_found',
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            )

          const presentedHash = input.presentedSecret.pipe(
            Redacted.value,
            sha256Hex,
          )
          // Check secret & scope FIRST in constant time so unauthenticated callers
          // cannot probe whether an arbitrary key ID is revoked or expired.
          const keyFailure = Match.value({
            scopeOrSecretMismatch:
              !constantTimeEqual({
                left: stored.secretHash,
                right: presentedHash,
              }) ||
              stored.record.organizationId !== input.organizationId ||
              stored.record.changeRequestKey !== input.changeRequestKey ||
              stored.record.attemptId !== input.attemptId,
            revoked: stored.record.revokedAtMs !== undefined,
            expired: nowMs > stored.record.expiresAtMs,
          }).pipe(
            Match.when(
              { scopeOrSecretMismatch: true },
              () => 'virtual_key_scope_mismatch' as const,
            ),
            Match.when({ revoked: true }, () => 'virtual_key_revoked' as const),
            Match.when({ expired: true }, () => 'virtual_key_expired' as const),
            Match.orElse(() => undefined),
          )
          if (keyFailure !== undefined) {
            return yield* MeteringGatewayError.make({ reason: keyFailure })
          }

          const reservation = yield* reserveVerificationBudget({
            organizationId: input.organizationId,
            installationId: input.installationId,
            changeRequestKey: input.changeRequestKey,
            attemptId: input.attemptId,
            kind: input.kind ?? 'llm_derivation',
            worstCaseMicroCents: input.worstCaseMicroCents,
            policy: input.policy ?? DEFAULT_BUDGET_POLICY,
          }).pipe(
            Effect.provideService(VerifierLedgerStore, verifierLedger),
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.tapErrorTag('BudgetDeniedError', () =>
              revokeAttemptVirtualKeys({
                organizationId: input.organizationId,
                attemptId: input.attemptId,
              }).pipe(Effect.ignore),
            ),
          )

          const settleWorstCaseOnAbnormalExit = settleVerificationBudget({
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            reservationId: reservation.reservationId,
            mode: 'cancelled',
          }).pipe(
            Effect.provideService(VerifierLedgerStore, verifierLedger),
            Effect.ignore,
          )

          // Interrupt- and defect-safe reserve->call->settle envelope:
          // if the upstream LLM stream is interrupted (Stop) or dies, the
          // reservation is STILL settled at worst-case reserve (`cancelled_kept_reserve`).
          return yield* Effect.uninterruptibleMask((restore) =>
            restore(
              upstream
                .invokeModelWithVirtualKey({
                  virtualKey: input.presentedSecret,
                  model: input.model,
                  promptDigest: input.promptDigest,
                  maxCostMicroCents: input.worstCaseMicroCents,
                })
                .pipe(
                  withObservedSpan('MeteringGatewayService.upstreamCall', {
                    organizationId: input.organizationId,
                    attemptId: input.attemptId,
                    model: input.model,
                  }),
                ),
            ).pipe(
              Effect.onExit((exit) =>
                Match.value(Exit.isFailure(exit)).pipe(
                  Match.when(true, () => settleWorstCaseOnAbnormalExit),
                  Match.when(false, () => Effect.void),
                  Match.exhaustive,
                ),
              ),
              Effect.flatMap((callResult) =>
                Match.value(callResult.outcome).pipe(
                  Match.when('completed', () =>
                    Match.value(callResult.confirmedActualMicroCents).pipe(
                      Match.when(Match.undefined, () =>
                        settleVerificationBudget({
                          organizationId: input.organizationId,
                          changeRequestKey: input.changeRequestKey,
                          reservationId: reservation.reservationId,
                          mode: 'cancelled',
                        }),
                      ),
                      Match.orElse((confirmedActualMicroCents) =>
                        settleVerificationBudget({
                          organizationId: input.organizationId,
                          changeRequestKey: input.changeRequestKey,
                          reservationId: reservation.reservationId,
                          mode: 'completed',
                          confirmedActualMicroCents,
                        }),
                      ),
                    ),
                  ),
                  Match.when('cancelled_confirmed', () =>
                    Match.value(callResult.confirmedActualMicroCents).pipe(
                      Match.when(Match.undefined, () =>
                        settleVerificationBudget({
                          organizationId: input.organizationId,
                          changeRequestKey: input.changeRequestKey,
                          reservationId: reservation.reservationId,
                          mode: 'cancelled',
                        }),
                      ),
                      Match.orElse((confirmedActualMicroCents) =>
                        settleVerificationBudget({
                          organizationId: input.organizationId,
                          changeRequestKey: input.changeRequestKey,
                          reservationId: reservation.reservationId,
                          mode: 'cancelled',
                          confirmedActualMicroCents,
                        }),
                      ),
                    ),
                  ),
                  Match.whenOr('cancelled_unconfirmed', 'failed', () =>
                    settleVerificationBudget({
                      organizationId: input.organizationId,
                      changeRequestKey: input.changeRequestKey,
                      reservationId: reservation.reservationId,
                      mode: 'cancelled',
                    }),
                  ),
                  Match.exhaustive,
                  Effect.provideService(VerifierLedgerStore, verifierLedger),
                  Effect.map((settled) => ({
                    reservationId: reservation.reservationId,
                    outcome: callResult.outcome,
                    settledMicroCents:
                      settled.settledMicroCents ?? input.worstCaseMicroCents,
                    outputSummaryDigest: callResult.outputSummaryDigest,
                  })),
                ),
              ),
            ),
          )
        },
      )

    const authorizeMcpStop: MeteringGatewayServiceShape['authorizeMcpStop'] =
      Effect.fn('MeteringGatewayService.authorizeMcpStop')(function* (input) {
        const normalizedCaller = Str.trim(input.callerSessionId)
        const normalizedImplementing = Match.value(
          input.implementingSessionId,
        ).pipe(
          Match.when(Match.undefined, () => undefined),
          Match.orElse((raw) => Str.trim(raw)),
        )
        if (
          normalizedCaller === '' ||
          (normalizedImplementing !== undefined &&
            normalizedImplementing === normalizedCaller)
        ) {
          yield* Effect.logWarning('mcp_stop_denied_conflicted_session').pipe(
            Effect.annotateLogs({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              actorUserId: input.actorUserId,
            }),
          )
          return yield* MeteringGatewayError.make({
            reason: 'stop_conflicted_session_forbidden',
          })
        }

        const nowMs = yield* Clock.currentTimeMillis
        const quota = yield* store.tryConsumeMcpStopQuota({
          organizationId: input.organizationId,
          changeRequestKey: input.changeRequestKey,
          nowMs,
          windowMs: gatewayPolicy.mcpStopWindowMs,
          maxRequests: gatewayPolicy.mcpStopMaxRequestsPerWindow,
        })
        if (!quota.allowed) {
          yield* Effect.logWarning('mcp_stop_denied_rate_limited').pipe(
            Effect.annotateLogs({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              actorUserId: input.actorUserId,
              requestsInWindow: quota.requestsInWindow,
            }),
          )
          return yield* MeteringGatewayError.make({
            reason: 'stop_rate_limited',
          })
        }
        yield* Effect.logInfo('mcp_stop_authorized').pipe(
          Effect.annotateLogs({
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            actorUserId: input.actorUserId,
            requestsInWindow: quota.requestsInWindow,
          }),
        )
        return {
          allowed: true as const,
          requestsInWindow: quota.requestsInWindow,
        }
      })

    return {
      issueAttemptVirtualKey,
      revokeAttemptVirtualKeys,
      executeMeteredModelCall,
      authorizeMcpStop,
    }
  }),
)
