import { describe, expect, layer } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { runEffectScenario } from '@patchplane/testing'
import {
  type BudgetPolicy,
  DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  DEFAULT_ORG_BUDGET_WINDOW_MS,
} from '@patchplane/domain/budget'
import {
  AttemptId,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import { makeInMemoryVerifierLedgerStore } from '../testing/InMemoryVerifierLedgerStore.ts'
import {
  approveForkExecutionBudget,
  initializeChangeRequestBudget,
  recordActiveExecutionSlice,
  reserveVerificationBudget,
  settleVerificationBudget,
} from './BudgetLedgerService.ts'

const ORG_ID = OrganizationId.make('org_budget')
const INSTALL_ID = InstallationId.make('2002')
const CR_KEY = makeChangeRequestKey({
  organizationId: ORG_ID,
  installationId: INSTALL_ID,
  repositoryNodeId: RepositoryNodeId.make('R_budget'),
  pullRequestNumber: PullRequestNumber.make(7),
})
const CR_KEY_2 = makeChangeRequestKey({
  organizationId: ORG_ID,
  installationId: INSTALL_ID,
  repositoryNodeId: RepositoryNodeId.make('R_budget'),
  pullRequestNumber: PullRequestNumber.make(8),
})

const STRICT_POLICY: BudgetPolicy = {
  changeRequestCapMicroCents: 1_000,
  organizationRollingCapMicroCents: 1_200,
  installationRollingCapMicroCents: 1_100,
  rollingWindowMs: DEFAULT_ORG_BUDGET_WINDOW_MS,
  maxActiveExecutionMs: DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  maxChallengeRounds: 2,
  requireApprovalForForkPr: true,
  requireApprovalForFirstTimeContributor: true,
}

const extractBudgetDenied = <A, E extends { readonly _tag: string }>(
  exit: Exit.Exit<A, E>,
) => {
  if (Exit.isSuccess(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    const err = found.success
    if (
      'reason' in err &&
      'changeRequestKey' in err &&
      err._tag === 'BudgetDeniedError'
    ) {
      return err
    }
  }
  return undefined
}

const ActiveSliceMsSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 100_000, maximum: 600_000 }),
)
const ActiveSliceArraySchema = Schema.Array(ActiveSliceMsSchema).check(
  Schema.isMinLength(3),
  Schema.isMaxLength(10),
)

describe('Phase 2A Budget Ledger, Fork Gating & Active-Time Accumulator (ADR 0012 §3)', () => {
  layer(SecureRandom.layerWebCrypto)((it) => {
    it.effect(
      'Given untrusted external fork and first-time contributor PRs, When verification reserves before approval or with unsafe amounts or mismatched installationId, Then exact BudgetDeniedError reasons enforce $0 spend until maintainer approval',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const mem = yield* given(
              'initialized external_fork and first_time_contributor change-request ledgers',
              Effect.gen(function* () {
                const handle = yield* makeInMemoryVerifierLedgerStore
                yield* Effect.gen(function* () {
                  yield* initializeChangeRequestBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    prTrustOrigin: 'external_fork',
                    policy: STRICT_POLICY,
                  })
                  yield* initializeChangeRequestBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY_2,
                    prTrustOrigin: 'first_time_contributor',
                    policy: STRICT_POLICY,
                  })
                }).pipe(
                  Effect.provideService(VerifierLedgerStore, handle.store),
                )
                return handle
              }),
            )

            const outcomes = yield* when(
              'testing fork denial, first-time contributor denial, unsafe integer amount, installation mismatch, approval unlock, and cross-CR settlement rejection',
              Effect.gen(function* () {
                const deniedFork = yield* Effect.exit(
                  reserveVerificationBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: AttemptId.make('att_fork_1'),
                    kind: 'llm_derivation',
                    worstCaseMicroCents: 200,
                    policy: {
                      ...STRICT_POLICY,
                      requireApprovalForForkPr: false,
                    },
                  }),
                )
                const deniedFirstTime = yield* Effect.exit(
                  reserveVerificationBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY_2,
                    attemptId: AttemptId.make('att_ftc_1'),
                    kind: 'llm_derivation',
                    worstCaseMicroCents: 200,
                    policy: STRICT_POLICY,
                  }),
                )
                const unsafeAmountExit = yield* Effect.exit(
                  reserveVerificationBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: AttemptId.make('att_unsafe'),
                    kind: 'llm_derivation',
                    worstCaseMicroCents: 1e20,
                    policy: STRICT_POLICY,
                  }),
                )
                const wrongInstallExit = yield* Effect.exit(
                  reserveVerificationBudget({
                    organizationId: ORG_ID,
                    installationId: InstallationId.make('9999'),
                    changeRequestKey: CR_KEY,
                    attemptId: AttemptId.make('att_wrong_inst'),
                    kind: 'llm_derivation',
                    worstCaseMicroCents: 200,
                    policy: STRICT_POLICY,
                  }),
                )
                const budgetAfterDeny = yield* mem.store.getChangeRequestBudget(
                  {
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                  },
                )
                yield* approveForkExecutionBudget({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                })
                const reservedAfterApproval = yield* reserveVerificationBudget({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: AttemptId.make('att_fork_2'),
                  kind: 'llm_derivation',
                  worstCaseMicroCents: 200,
                  policy: STRICT_POLICY,
                })
                const crossCrSettleExit = yield* Effect.exit(
                  settleVerificationBudget({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY_2,
                    reservationId: reservedAfterApproval.reservationId,
                    mode: 'completed',
                    confirmedActualMicroCents: 50,
                  }),
                )
                return {
                  deniedFork,
                  deniedFirstTime,
                  unsafeAmountExit,
                  wrongInstallExit,
                  budgetAfterDeny,
                  reservedAfterApproval,
                  crossCrSettleExit,
                }
              }).pipe(Effect.provideService(VerifierLedgerStore, mem.store)),
            )

            yield* then(
              'every guard fails with its exact BudgetDeniedError reason, $0 is spent pre-approval, and cross-CR settlement is blocked',
              Effect.sync(() => {
                expect(extractBudgetDenied(outcomes.deniedFork)?.reason).toBe(
                  'fork_pr_unapproved',
                )
                expect(
                  extractBudgetDenied(outcomes.deniedFirstTime)?.reason,
                ).toBe('first_time_contributor_unapproved')
                expect(
                  extractBudgetDenied(outcomes.unsafeAmountExit)?.reason,
                ).toBe('invalid_budget_amount')
                expect(
                  extractBudgetDenied(outcomes.wrongInstallExit)?.reason,
                ).toBe('installation_mismatch')
                expect(Option.isSome(outcomes.budgetAfterDeny)).toBe(true)
                if (Option.isSome(outcomes.budgetAfterDeny)) {
                  expect(outcomes.budgetAfterDeny.value.spentMicroCents).toBe(0)
                  expect(
                    outcomes.budgetAfterDeny.value.reservedMicroCents,
                  ).toBe(0)
                }
                expect(outcomes.reservedAfterApproval.status).toBe('reserved')
                const crossErr = extractBudgetDenied(outcomes.crossCrSettleExit)
                expect(crossErr?.reason).toBe('reservation_not_found')
                expect(crossErr?.changeRequestKey).toBe(CR_KEY_2)
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given reservations across a rolling window rollover, When Window 1 reservation settles after Window 2 opens, Then unconfirmed cancellation keeps reserve and late settlement never wipes Window 2 active reserves',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const mem = yield* given(
              'two same-repo CRs sharing an installation rolling cap of 1100 across a rolling window boundary',
              Effect.gen(function* () {
                const handle = yield* makeInMemoryVerifierLedgerStore
                return yield* Effect.gen(function* () {
                  yield* initializeChangeRequestBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    prTrustOrigin: 'same_repo_member',
                    policy: STRICT_POLICY,
                  })
                  yield* initializeChangeRequestBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY_2,
                    prTrustOrigin: 'same_repo_member',
                    policy: STRICT_POLICY,
                  })
                  const w1Res = yield* reserveVerificationBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: AttemptId.make('att_w1'),
                    kind: 'llm_derivation',
                    worstCaseMicroCents: 600,
                    policy: STRICT_POLICY,
                  })
                  return { handle, w1Res }
                }).pipe(
                  Effect.provideService(VerifierLedgerStore, handle.store),
                )
              }),
            )

            const settled = yield* when(
              'the rolling window expires, CR-2 reserves 800 in Window 2, Window 1 reservation cancels without confirmed usage, and CR-2 attempts a 400 reservation that would overshoot Window 2 cap of 1100',
              Effect.gen(function* () {
                yield* TestClock.adjust(DEFAULT_ORG_BUDGET_WINDOW_MS + 1_000)
                const w2Res = yield* reserveVerificationBudget({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY_2,
                  attemptId: AttemptId.make('att_w2_a'),
                  kind: 'llm_adaptation',
                  worstCaseMicroCents: 800,
                  policy: STRICT_POLICY,
                })
                const w1Settled = yield* settleVerificationBudget({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  reservationId: mem.w1Res.reservationId,
                  mode: 'cancelled',
                })
                const w2OvershootExit = yield* Effect.exit(
                  reserveVerificationBudget({
                    organizationId: ORG_ID,
                    installationId: INSTALL_ID,
                    changeRequestKey: CR_KEY,
                    attemptId: AttemptId.make('att_w2_b'),
                    kind: 'sandbox_execution',
                    worstCaseMicroCents: 400,
                    policy: STRICT_POLICY,
                  }),
                )
                const w2Settled = yield* settleVerificationBudget({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY_2,
                  reservationId: w2Res.reservationId,
                  mode: 'completed',
                  confirmedActualMicroCents: 150,
                })
                return { w1Settled, w2OvershootExit, w2Settled }
              }).pipe(
                Effect.provideService(VerifierLedgerStore, mem.handle.store),
              ),
            )

            yield* then(
              'W1 unconfirmed cancellation keeps full 600 reserve, W2 active 800 reserve remains protected so +400 fails with installation_cap_exceeded, and W2 completes cleanly at 150',
              Effect.sync(() => {
                expect(settled.w1Settled.status).toBe('cancelled_kept_reserve')
                expect(settled.w1Settled.settledMicroCents).toBe(600)
                expect(
                  extractBudgetDenied(settled.w2OvershootExit)?.reason,
                ).toBe('installation_cap_exceeded')
                expect(settled.w2Settled.status).toBe('settled')
                expect(settled.w2Settled.settledMicroCents).toBe(150)
              }),
            )
          }),
        ),
    )

    it.effect.prop(
      'active-time accumulator clamps at maxActiveExecutionMs on overshoot and never allows subsequent non-zero slices past the cap',
      [ActiveSliceArraySchema],
      ([slices]) =>
        Effect.gen(function* () {
          const handle = yield* makeInMemoryVerifierLedgerStore
          yield* Effect.gen(function* () {
            yield* initializeChangeRequestBudget({
              organizationId: ORG_ID,
              installationId: INSTALL_ID,
              changeRequestKey: CR_KEY,
              prTrustOrigin: 'same_repo_member',
              policy: STRICT_POLICY,
            })

            let expectedActive = 0
            for (const delta of slices) {
              const exit = yield* Effect.exit(
                recordActiveExecutionSlice({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  deltaActiveMs: delta,
                }),
              )
              if (
                expectedActive + delta <=
                STRICT_POLICY.maxActiveExecutionMs
              ) {
                expect(Exit.isSuccess(exit)).toBe(true)
                expectedActive += delta
              } else {
                expect(extractBudgetDenied(exit)?.reason).toBe(
                  'active_time_exceeded',
                )
                expectedActive = STRICT_POLICY.maxActiveExecutionMs
              }
            }
            const finalBudget = yield* handle.store.getChangeRequestBudget({
              organizationId: ORG_ID,
              changeRequestKey: CR_KEY,
            })
            expect(Option.isSome(finalBudget)).toBe(true)
            if (Option.isSome(finalBudget)) {
              expect(finalBudget.value.activeExecutionMs).toBe(expectedActive)
              expect(finalBudget.value.activeExecutionMs).toBeLessThanOrEqual(
                STRICT_POLICY.maxActiveExecutionMs,
              )
            }
          }).pipe(Effect.provideService(VerifierLedgerStore, handle.store))
        }),
    )
  })
})
