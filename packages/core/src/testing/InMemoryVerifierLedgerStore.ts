import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import * as Result from 'effect/Result'
import * as Semaphore from 'effect/Semaphore'
import type {
  ActiveTimeAccumulationResult,
  BudgetReservationRecord,
  ChangeRequestBudgetState,
} from '@patchplane/domain/budget'
import {
  BudgetDeniedError,
  type DomainValidationError,
  ReportPublicationFenceError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  computePatchReportContentDigest,
  type ForgePublicationRecord,
  type PatchReportSnapshot,
  type ReportArtifactRef,
} from '@patchplane/domain/report'
import type {
  ChallengeLineageEntry,
  DerivedCheckSet,
} from '@patchplane/domain/verifier'
import {
  VerifierLedgerStore,
  type VerifierLedgerStoreShape,
} from '../ports/VerifierLedgerStore.ts'
import { projectPatchReportPure } from '../services/PatchReportProjector.ts'

interface ScopeLedgerState {
  readonly windowStartMs: number
  readonly windowEndMs: number
  readonly capMicroCents: number
  readonly spentMicroCents: number
  readonly reservedMicroCents: number
}

interface StoredArtifactEntry {
  readonly organizationId: string
  readonly changeRequestKey: string
  readonly artifact: ReportArtifactRef
}

interface InMemoryVerifierState {
  readonly budgets: ReadonlyMap<string, ChangeRequestBudgetState>
  readonly scopeLedgers: ReadonlyMap<string, ScopeLedgerState>
  readonly reservations: ReadonlyMap<string, BudgetReservationRecord>
  readonly checkSets: ReadonlyMap<string, DerivedCheckSet>
  readonly challenges: ReadonlyMap<string, ReadonlyArray<ChallengeLineageEntry>>
  readonly artifacts: ReadonlyMap<string, StoredArtifactEntry>
  readonly reports: ReadonlyMap<string, ReadonlyArray<PatchReportSnapshot>>
  readonly publications: ReadonlyMap<string, ForgePublicationRecord>
}

const emptyState: InMemoryVerifierState = {
  budgets: new Map(),
  scopeLedgers: new Map(),
  reservations: new Map(),
  checkSets: new Map(),
  challenges: new Map(),
  artifacts: new Map(),
  reports: new Map(),
  publications: new Map(),
}

const crKey = (orgId: string, changeRequestKey: string): string =>
  `${orgId}|${changeRequestKey}`

const orgScopeKey = (orgId: string): string => `${orgId}|org`

const installScopeKey = (orgId: string, installationId: string): string =>
  `${orgId}|inst:${installationId}`

const ensureScopeLedger = (
  current: ScopeLedgerState | undefined,
  initialCapMicroCents: number,
  rollingWindowMs: number,
  nowMs: number,
): ScopeLedgerState => {
  if (current === undefined) {
    return {
      windowStartMs: nowMs,
      windowEndMs: nowMs + rollingWindowMs,
      capMicroCents: initialCapMicroCents,
      spentMicroCents: 0,
      reservedMicroCents: 0,
    }
  }
  if (nowMs >= current.windowEndMs) {
    return {
      windowStartMs: nowMs,
      windowEndMs: nowMs + rollingWindowMs,
      capMicroCents: current.capMicroCents,
      spentMicroCents: 0,
      reservedMicroCents: 0,
    }
  }
  return current
}

const findMaxReport = (
  list: ReadonlyArray<PatchReportSnapshot>,
): Option.Option<PatchReportSnapshot> => {
  let latest: PatchReportSnapshot | undefined
  for (const item of list) {
    if (latest === undefined || item.reportVersion > latest.reportVersion) {
      latest = item
    }
  }
  return Option.fromNullishOr(latest)
}

const listArtifactsForCr = (
  state: InMemoryVerifierState,
  organizationId: string,
  changeRequestKey: string,
): ReadonlyArray<ReportArtifactRef> => {
  const matched: Array<ReportArtifactRef> = []
  for (const entry of state.artifacts.values()) {
    if (
      entry.organizationId === organizationId &&
      entry.changeRequestKey === changeRequestKey
    ) {
      matched.push(entry.artifact)
    }
  }
  return matched
}

export const makeInMemoryVerifierLedgerStore: Effect.Effect<{
  readonly store: VerifierLedgerStoreShape
  readonly layer: Layer.Layer<VerifierLedgerStore>
}> = Effect.gen(function* () {
  const stateRef = yield* Ref.make<InMemoryVerifierState>(emptyState)
  const reportLock = yield* Semaphore.make(1)

  const store: VerifierLedgerStoreShape = {
    initChangeRequestBudget: (input) =>
      Ref.modify(stateRef, (state) => {
        const key = crKey(input.organizationId, input.changeRequestKey)
        const existing = state.budgets.get(key)
        if (existing !== undefined) {
          return [existing, state] as const
        }
        const record: ChangeRequestBudgetState = {
          organizationId: input.organizationId,
          installationId: input.installationId,
          changeRequestKey: input.changeRequestKey,
          prTrustOrigin: input.prTrustOrigin,
          requireApprovalForForkPr: input.policy.requireApprovalForForkPr,
          requireApprovalForFirstTimeContributor:
            input.policy.requireApprovalForFirstTimeContributor,
          forkExecutionApproved: input.prTrustOrigin === 'same_repo_member',
          capMicroCents: input.policy.changeRequestCapMicroCents,
          spentMicroCents: 0,
          reservedMicroCents: 0,
          maxActiveExecutionMs: input.policy.maxActiveExecutionMs,
          activeExecutionMs: 0,
          maxChallengeRounds: input.policy.maxChallengeRounds,
          challengeRoundsUsed: 0,
          updatedAtMs: input.nowMs,
        }
        const nextBudgets = new Map(state.budgets)
        nextBudgets.set(key, record)
        return [record, { ...state, budgets: nextBudgets }] as const
      }),

    approveForkExecution: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<ChangeRequestBudgetState, BudgetDeniedError>,
          InMemoryVerifierState,
        ] => {
          const key = crKey(input.organizationId, input.changeRequestKey)
          const existing = state.budgets.get(key)
          if (existing === undefined) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'budget_not_initialized',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }
          const updated: ChangeRequestBudgetState = {
            ...existing,
            forkExecutionApproved: true,
            updatedAtMs: input.nowMs,
          }
          const nextBudgets = new Map(state.budgets)
          nextBudgets.set(key, updated)
          return [Result.succeed(updated), { ...state, budgets: nextBudgets }]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),

    getChangeRequestBudget: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromNullishOr(
            state.budgets.get(
              crKey(input.organizationId, input.changeRequestKey),
            ),
          ),
        ),
      ),

    reserveBudgetAtomic: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<BudgetReservationRecord, BudgetDeniedError>,
          InMemoryVerifierState,
        ] => {
          const key = crKey(input.organizationId, input.changeRequestKey)
          const budget = state.budgets.get(key)
          if (budget === undefined) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'budget_not_initialized',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          if (budget.installationId !== input.installationId) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'installation_mismatch',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          if (
            budget.prTrustOrigin === 'external_fork' &&
            budget.requireApprovalForForkPr &&
            !budget.forkExecutionApproved
          ) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'fork_pr_unapproved',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          if (
            budget.prTrustOrigin === 'first_time_contributor' &&
            budget.requireApprovalForFirstTimeContributor &&
            !budget.forkExecutionApproved
          ) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'first_time_contributor_unapproved',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          if (
            input.worstCaseMicroCents >
            budget.capMicroCents -
              budget.spentMicroCents -
              budget.reservedMicroCents
          ) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'change_request_cap_exceeded',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          const iKey = installScopeKey(
            input.organizationId,
            input.installationId,
          )
          const installLedger = ensureScopeLedger(
            state.scopeLedgers.get(iKey),
            input.policy.installationRollingCapMicroCents,
            input.policy.rollingWindowMs,
            input.nowMs,
          )
          if (
            input.worstCaseMicroCents >
            installLedger.capMicroCents -
              installLedger.spentMicroCents -
              installLedger.reservedMicroCents
          ) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'installation_cap_exceeded',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          const oKey = orgScopeKey(input.organizationId)
          const orgLedger = ensureScopeLedger(
            state.scopeLedgers.get(oKey),
            input.policy.organizationRollingCapMicroCents,
            input.policy.rollingWindowMs,
            input.nowMs,
          )
          if (
            input.worstCaseMicroCents >
            orgLedger.capMicroCents -
              orgLedger.spentMicroCents -
              orgLedger.reservedMicroCents
          ) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'organization_cap_exceeded',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          const nextBudget: ChangeRequestBudgetState = {
            ...budget,
            reservedMicroCents:
              budget.reservedMicroCents + input.worstCaseMicroCents,
            updatedAtMs: input.nowMs,
          }
          const nextBudgets = new Map(state.budgets)
          nextBudgets.set(key, nextBudget)

          const nextScopes = new Map(state.scopeLedgers)
          nextScopes.set(iKey, {
            ...installLedger,
            reservedMicroCents:
              installLedger.reservedMicroCents + input.worstCaseMicroCents,
          })
          nextScopes.set(oKey, {
            ...orgLedger,
            reservedMicroCents:
              orgLedger.reservedMicroCents + input.worstCaseMicroCents,
          })

          const reservation: BudgetReservationRecord = {
            reservationId: input.reservationId,
            organizationId: input.organizationId,
            installationId: input.installationId,
            changeRequestKey: input.changeRequestKey,
            attemptId: input.attemptId,
            kind: input.kind,
            reservedMicroCents: input.worstCaseMicroCents,
            orgWindowStartMs: orgLedger.windowStartMs,
            installationWindowStartMs: installLedger.windowStartMs,
            status: 'reserved',
            createdAtMs: input.nowMs,
          }
          const nextReservations = new Map(state.reservations)
          nextReservations.set(
            `${input.organizationId}|${input.reservationId}`,
            reservation,
          )

          return [
            Result.succeed(reservation),
            {
              ...state,
              budgets: nextBudgets,
              scopeLedgers: nextScopes,
              reservations: nextReservations,
            },
          ]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),

    settleBudgetAtomic: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<BudgetReservationRecord, BudgetDeniedError>,
          InMemoryVerifierState,
        ] => {
          const resKey = `${input.organizationId}|${input.reservationId}`
          const existing = state.reservations.get(resKey)
          if (
            existing === undefined ||
            existing.changeRequestKey !== input.changeRequestKey
          ) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'reservation_not_found',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }
          if (existing.status !== 'reserved') {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'reservation_already_settled',
                  changeRequestKey: existing.changeRequestKey,
                }),
              ),
              state,
            ]
          }

          const settledAmount: number = Match.value(input.mode).pipe(
            Match.when(
              'completed',
              () =>
                input.confirmedActualMicroCents ?? existing.reservedMicroCents,
            ),
            Match.when('cancelled', () =>
              Match.value(input.confirmedActualMicroCents).pipe(
                Match.when(undefined, () => existing.reservedMicroCents),
                Match.orElse((confirmed) => confirmed),
              ),
            ),
            Match.exhaustive,
          )
          const nextStatus: BudgetReservationRecord['status'] = Match.value(
            input.mode,
          ).pipe(
            Match.when('completed', () => 'settled' as const),
            Match.when('cancelled', () =>
              Match.value(input.confirmedActualMicroCents).pipe(
                Match.when(undefined, () => 'cancelled_kept_reserve' as const),
                Match.orElse(() => 'cancelled_settled_confirmed' as const),
              ),
            ),
            Match.exhaustive,
          )

          const key = crKey(existing.organizationId, existing.changeRequestKey)
          const budget = state.budgets.get(key)
          const nextBudgets = new Map(state.budgets)
          if (budget !== undefined) {
            nextBudgets.set(key, {
              ...budget,
              reservedMicroCents: Math.max(
                0,
                budget.reservedMicroCents - existing.reservedMicroCents,
              ),
              spentMicroCents: budget.spentMicroCents + settledAmount,
              updatedAtMs: input.nowMs,
            })
          }

          const nextScopes = new Map(state.scopeLedgers)
          const scopeUpdates: ReadonlyArray<readonly [string, number]> = [
            [
              installScopeKey(existing.organizationId, existing.installationId),
              existing.installationWindowStartMs,
            ],
            [orgScopeKey(existing.organizationId), existing.orgWindowStartMs],
          ]
          for (const [sKey, expectedWindowStartMs] of scopeUpdates) {
            const scope = nextScopes.get(sKey)
            if (
              scope !== undefined &&
              scope.windowStartMs === expectedWindowStartMs
            ) {
              nextScopes.set(sKey, {
                ...scope,
                reservedMicroCents: Math.max(
                  0,
                  scope.reservedMicroCents - existing.reservedMicroCents,
                ),
                spentMicroCents: scope.spentMicroCents + settledAmount,
              })
            }
          }

          const settledRecord: BudgetReservationRecord = {
            ...existing,
            settledMicroCents: settledAmount,
            status: nextStatus,
            settledAtMs: input.nowMs,
          }
          const nextReservations = new Map(state.reservations)
          nextReservations.set(resKey, settledRecord)

          return [
            Result.succeed(settledRecord),
            {
              ...state,
              budgets: nextBudgets,
              scopeLedgers: nextScopes,
              reservations: nextReservations,
            },
          ]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),

    accumulateActiveExecutionTime: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<ActiveTimeAccumulationResult, BudgetDeniedError>,
          InMemoryVerifierState,
        ] => {
          const key = crKey(input.organizationId, input.changeRequestKey)
          const budget = state.budgets.get(key)
          if (budget === undefined) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'budget_not_initialized',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }
          const remaining =
            budget.maxActiveExecutionMs - budget.activeExecutionMs
          if (input.deltaActiveMs > remaining) {
            const clamped: ChangeRequestBudgetState = {
              ...budget,
              activeExecutionMs: budget.maxActiveExecutionMs,
              updatedAtMs: input.nowMs,
            }
            const nextBudgets = new Map(state.budgets)
            nextBudgets.set(key, clamped)
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'active_time_exceeded',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              { ...state, budgets: nextBudgets },
            ]
          }
          const nextActive = budget.activeExecutionMs + input.deltaActiveMs
          const updated: ChangeRequestBudgetState = {
            ...budget,
            activeExecutionMs: nextActive,
            updatedAtMs: input.nowMs,
          }
          const nextBudgets = new Map(state.budgets)
          nextBudgets.set(key, updated)
          const result: ActiveTimeAccumulationResult = {
            changeRequestKey: input.changeRequestKey,
            activeExecutionMs: nextActive,
            remainingActiveMs: budget.maxActiveExecutionMs - nextActive,
          }
          return [Result.succeed(result), { ...state, budgets: nextBudgets }]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),

    findDerivedCheckSetByDigest: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          Option.fromNullishOr(
            state.checkSets.get(
              `${input.organizationId}|${input.changeRequestKey}|${input.digest}`,
            ),
          ),
        ),
      ),

    saveDerivedCheckSet: (input) =>
      Ref.modify(stateRef, (state) => {
        const key = `${input.organizationId}|${input.changeRequestKey}|${input.checkSet.digest}`
        const existing = state.checkSets.get(key)
        if (existing !== undefined) {
          return [existing, state] as const
        }
        const next = new Map(state.checkSets)
        next.set(key, input.checkSet)
        return [input.checkSet, { ...state, checkSets: next }] as const
      }),

    recordChallengeLineage: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<ChallengeLineageEntry, BudgetDeniedError>,
          InMemoryVerifierState,
        ] => {
          const bKey = crKey(input.organizationId, input.changeRequestKey)
          const budget = state.budgets.get(bKey)
          if (budget === undefined) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'budget_not_initialized',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }
          if (budget.challengeRoundsUsed + 1 > budget.maxChallengeRounds) {
            return [
              Result.fail(
                BudgetDeniedError.make({
                  reason: 'challenge_round_cap_exceeded',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              state,
            ]
          }
          const nextBudgets = new Map(state.budgets)
          nextBudgets.set(bKey, {
            ...budget,
            challengeRoundsUsed: budget.challengeRoundsUsed + 1,
            updatedAtMs: input.nowMs,
          })
          const prior = state.challenges.get(bKey) ?? []
          const nextChallenges = new Map(state.challenges)
          nextChallenges.set(bKey, [...prior, input.entry])
          return [
            Result.succeed(input.entry),
            { ...state, budgets: nextBudgets, challenges: nextChallenges },
          ]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),

    listChallengeLineage: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map(
          (state) =>
            state.challenges.get(
              crKey(input.organizationId, input.changeRequestKey),
            ) ?? [],
        ),
      ),

    upsertReportArtifact: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<ReportArtifactRef, StoragePersistenceError>,
          InMemoryVerifierState,
        ] => {
          const aKey = `${input.organizationId}|${input.artifact.artifactId}`
          const existing = state.artifacts.get(aKey)
          if (
            existing !== undefined &&
            existing.changeRequestKey !== input.changeRequestKey
          ) {
            return [
              Result.fail(
                StoragePersistenceError.make({
                  operation: 'upsertReportArtifact',
                  errorTag: 'ArtifactChangeRequestConflict',
                }),
              ),
              state,
            ]
          }
          const merged: ReportArtifactRef = Match.value(existing).pipe(
            Match.when(undefined, () => input.artifact),
            Match.orElse((prev) => ({
              ...prev.artifact,
              availability: input.artifact.availability,
              expiresAtMs: input.artifact.expiresAtMs,
            })),
          )
          const nextArtifacts = new Map(state.artifacts)
          nextArtifacts.set(aKey, {
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            artifact: merged,
          })
          return [
            Result.succeed(merged),
            { ...state, artifacts: nextArtifacts },
          ]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),

    listReportArtifacts: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          listArtifactsForCr(
            state,
            input.organizationId,
            input.changeRequestKey,
          ),
        ),
      ),

    projectPatchReportAtomic: (input) =>
      reportLock.withPermits(1)(
        Effect.gen(function* () {
          const snapshot = yield* Ref.get(stateRef).pipe(
            Effect.flatMap((state) => {
              const key = crKey(input.organizationId, input.changeRequestKey)
              const list = state.reports.get(key) ?? []
              const latest = findMaxReport(list)
              const nextVersion = Option.match(latest, {
                onNone: () => 1,
                onSome: (prev) => prev.reportVersion + 1,
              })
              const budget = state.budgets.get(key)
              return projectPatchReportPure({
                reportId: input.reportId,
                reportVersion: nextVersion,
                organizationId: input.organizationId,
                changeRequestKey: input.changeRequestKey,
                attemptId: input.attemptId,
                attemptGeneration: input.attemptGeneration,
                headSha: input.headSha,
                tarballSha256: input.tarballSha256,
                judged: input.judged,
                waivedRequirementsCount: input.waivedRequirementsCount,
                derivedCheckSetDigest: input.derivedCheckSetDigest,
                informationFlow: input.informationFlow,
                challengeLineage: state.challenges.get(key) ?? [],
                artifacts: listArtifactsForCr(
                  state,
                  input.organizationId,
                  input.changeRequestKey,
                ),
                untrustedTitle: input.untrustedTitle,
                untrustedSummary: input.untrustedSummary,
                budgetSpentMicroCents: budget?.spentMicroCents ?? 0,
                activeExecutionMs: budget?.activeExecutionMs ?? 0,
                projectedAtMs: input.projectedAtMs,
              })
            }),
          )

          return yield* Ref.modify(
            stateRef,
            (
              state,
            ): readonly [
              Result.Result<
                PatchReportSnapshot,
                DomainValidationError | StoragePersistenceError
              >,
              InMemoryVerifierState,
            ] => {
              const key = crKey(input.organizationId, input.changeRequestKey)
              const list = state.reports.get(key) ?? []
              const duplicate = Arr.some(
                list,
                (item) => item.reportVersion === snapshot.reportVersion,
              )
              if (duplicate) {
                return [
                  Result.fail(
                    StoragePersistenceError.make({
                      operation: 'projectPatchReportAtomic',
                      errorTag: 'DuplicateReportVersion',
                    }),
                  ),
                  state,
                ]
              }
              const nextReports = new Map(state.reports)
              nextReports.set(key, [...list, snapshot])
              return [
                Result.succeed(snapshot),
                { ...state, reports: nextReports },
              ]
            },
          ).pipe(Effect.flatMap(Effect.fromResult))
        }),
      ),

    expireArtifactAndReprojectAtomic: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Option.Option<PatchReportSnapshot>,
          InMemoryVerifierState,
        ] => {
          const aKey = `${input.organizationId}|${input.artifactId}`
          const existingArtifact = state.artifacts.get(aKey)
          if (
            existingArtifact === undefined ||
            existingArtifact.changeRequestKey !== input.changeRequestKey
          ) {
            return [Option.none<PatchReportSnapshot>(), state]
          }
          const updatedArtifact: ReportArtifactRef = {
            ...existingArtifact.artifact,
            availability: input.availability,
          }
          const nextArtifacts = new Map(state.artifacts)
          nextArtifacts.set(aKey, {
            ...existingArtifact,
            artifact: updatedArtifact,
          })

          const nextStateWithArtifact: InMemoryVerifierState = {
            ...state,
            artifacts: nextArtifacts,
          }
          const key = crKey(input.organizationId, input.changeRequestKey)
          const list = state.reports.get(key) ?? []
          const latest = findMaxReport(list)
          if (Option.isNone(latest)) {
            return [Option.none<PatchReportSnapshot>(), nextStateWithArtifact]
          }
          const prev = latest.value
          const refreshedArtifacts = listArtifactsForCr(
            nextStateWithArtifact,
            input.organizationId,
            input.changeRequestKey,
          )
          const nextWithoutDigest: Omit<PatchReportSnapshot, 'contentDigest'> =
            {
              ...prev,
              reportId: input.nextReportId,
              reportVersion: prev.reportVersion + 1,
              artifacts: refreshedArtifacts,
              projectedAtMs: input.nowMs,
            }
          const nextReport: PatchReportSnapshot = {
            ...nextWithoutDigest,
            contentDigest: computePatchReportContentDigest(nextWithoutDigest),
          }
          const nextReports = new Map(state.reports)
          nextReports.set(key, [...list, nextReport])
          return [
            Option.some(nextReport),
            {
              ...nextStateWithArtifact,
              reports: nextReports,
            },
          ]
        },
      ).pipe(reportLock.withPermits(1)),

    getLatestPatchReport: (input) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) =>
          findMaxReport(
            state.reports.get(
              crKey(input.organizationId, input.changeRequestKey),
            ) ?? [],
          ),
        ),
      ),

    recordForgePublicationFenced: (input) =>
      Ref.modify(
        stateRef,
        (
          state,
        ): readonly [
          Result.Result<
            ForgePublicationRecord,
            ReportPublicationFenceError | StoragePersistenceError
          >,
          InMemoryVerifierState,
        ] => {
          const reportsList =
            state.reports.get(
              crKey(input.organizationId, input.changeRequestKey),
            ) ?? []
          const reportExists = Arr.some(
            reportsList,
            (item) => item.reportVersion === input.reportVersion,
          )
          if (!reportExists) {
            return [
              Result.fail(
                StoragePersistenceError.make({
                  operation: 'recordForgePublicationFenced',
                  errorTag: 'ReportVersionNotFound',
                }),
              ),
              state,
            ]
          }
          const pKey = `${input.organizationId}|${input.changeRequestKey}|${input.targetKind}`
          const existing = state.publications.get(pKey)
          if (
            existing !== undefined &&
            input.reportVersion <= existing.publishedReportVersion
          ) {
            return [
              Result.fail(
                ReportPublicationFenceError.make({
                  changeRequestKey: input.changeRequestKey,
                  attemptedVersion: input.reportVersion,
                  publishedVersion: existing.publishedReportVersion,
                }),
              ),
              state,
            ]
          }
          const record: ForgePublicationRecord = {
            organizationId: input.organizationId,
            changeRequestKey: input.changeRequestKey,
            targetKind: input.targetKind,
            externalId: input.externalId,
            publishedReportVersion: input.reportVersion,
            publishedAtMs: input.publishedAtMs,
          }
          const nextPublications = new Map(state.publications)
          nextPublications.set(pKey, record)
          return [
            Result.succeed(record),
            { ...state, publications: nextPublications },
          ]
        },
      ).pipe(Effect.flatMap(Effect.fromResult)),
  }

  return {
    store,
    layer: Layer.succeed(VerifierLedgerStore, store),
  }
})
