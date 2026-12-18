import { BunFileSystem, BunPath } from '@effect/platform-bun'
import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Order from 'effect/Order'
import * as Path from 'effect/Path'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { SqlClient, SqlSchema } from 'effect/sql'
import { runEffectScenario } from '@patchplane/testing'
import {
  VerifierLedgerStore,
  type VerifierLedgerStoreShape,
} from '../../packages/core/src/ports/VerifierLedgerStore.ts'
import {
  initializeChangeRequestBudget,
  recordActiveExecutionSlice,
  reserveVerificationBudget,
  settleVerificationBudget,
} from '../../packages/core/src/services/BudgetLedgerService.ts'
import {
  projectAndPersistPatchReport,
  publishPatchReportFenced,
  reprojectReportOnArtifactExpiry,
} from '../../packages/core/src/services/PatchReportProjector.ts'
import {
  freezePhase1CheckIntents,
  judgeExecutionFromSupervisor,
  recordDerivedCheckChallenge,
  validateAndSealAdaptedCheckSet,
} from '../../packages/core/src/services/VerifierIndependenceService.ts'
import { sha256Hex } from '../../packages/domain/src/authority.ts'
import {
  type BudgetPolicy,
  type BudgetReservationRecord,
  DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  DEFAULT_ORG_BUDGET_WINDOW_MS,
} from '../../packages/domain/src/budget.ts'
import {
  ArtifactId,
  AttemptId,
  CheckIntentId,
  CommitSha,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  UserId,
} from '../../packages/domain/src/ids.ts'
import { makePostgresSqlClientLayer } from '../../packages/plugins/src/postgres/pg-client.ts'
import { withTenantTransaction } from '../../packages/plugins/src/postgres/rls.ts'
import {
  AUTHORITY_MIGRATION_PATH,
  VERIFIER_LEDGER_MIGRATION_PATH,
} from '../../packages/plugins/src/postgres/schema-manifest.ts'
import { VerifierLedgerStorePgLive } from '../../packages/plugins/src/postgres/verifier-ledger-store-pg.ts'

const REPO_ROOT_URL = new URL('../..', import.meta.url)

const TestDatabaseUrlConfig = Config.option(
  Config.Redacted('PATCHPLANE_TEST_DATABASE_URL'),
)
const TestAdminDatabaseUrlConfig = Config.option(
  Config.Redacted('PATCHPLANE_TEST_ADMIN_DATABASE_URL'),
)
const TestDatabaseSslConfig = Config.Boolean(
  'PATCHPLANE_TEST_DATABASE_SSL',
).pipe(Config.withDefault(false))

interface VerifierLedgerPgHandles {
  readonly sql: SqlClient.SqlClient
  readonly store: VerifierLedgerStoreShape
}

class OptionalVerifierLedgerPostgres extends Context.Service<
  OptionalVerifierLedgerPostgres,
  Option.Option<VerifierLedgerPgHandles>
>()(
  'patchplane-monorepo/tests/integration/postgres-verifier-ledger.test/OptionalVerifierLedgerPostgres',
) {}

const OptionalVerifierLedgerPostgresLayer = Layer.effect(
  OptionalVerifierLedgerPostgres,
  Effect.gen(function* () {
    const maybeUrl = yield* TestDatabaseUrlConfig
    const maybeAdminUrl = yield* TestAdminDatabaseUrlConfig
    const ssl = yield* TestDatabaseSslConfig
    return yield* Match.value(maybeUrl).pipe(
      Match.when(Option.isNone, () => Effect.succeedNone),
      Match.when(Option.isSome, ({ value: url }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const rootPath = yield* path.fromFileUrl(REPO_ROOT_URL)
          const adminUrl = Option.getOrElse(maybeAdminUrl, () => url)
          const adminServices = yield* Layer.build(
            makePostgresSqlClientLayer({
              url: adminUrl,
              ssl,
              maxConnections: 2,
              applicationName: 'patchplane-phase2-pg-migrate',
            }),
          )
          const adminSql = Context.get(adminServices, SqlClient.SqlClient)
          const checkTables = SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({
              hasPhase1: Schema.Boolean,
              hasPhase2: Schema.Boolean,
            }),
            execute: () => adminSql`
              SELECT
                to_regclass('public.organizations') IS NOT NULL AS "hasPhase1",
                to_regclass('public.change_request_budgets') IS NOT NULL AS "hasPhase2"
            `,
          })
          const status = yield* checkTables(undefined)
          if (!status.hasPhase1) {
            const ddl1 = yield* fs.readFileString(
              path.join(path.resolve(rootPath), AUTHORITY_MIGRATION_PATH),
            )
            yield* adminSql.unsafe(ddl1)
          }
          if (!status.hasPhase2) {
            const ddl2 = yield* fs.readFileString(
              path.join(path.resolve(rootPath), VERIFIER_LEDGER_MIGRATION_PATH),
            )
            yield* adminSql.unsafe(ddl2)
          }

          const appPgLayer = Layer.provideMerge(
            VerifierLedgerStorePgLive,
            makePostgresSqlClientLayer({
              url,
              ssl,
              maxConnections: 8,
              applicationName: 'patchplane-phase2-pg-test',
            }),
          )
          const services = yield* Layer.build(appPgLayer)
          const sql = Context.get(services, SqlClient.SqlClient)
          const store = Context.get(services, VerifierLedgerStore)
          return Option.some<VerifierLedgerPgHandles>({ sql, store })
        }),
      ),
      Match.exhaustive,
    )
  }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      BunFileSystem.layer,
      BunPath.layer,
      SecureRandom.layerWebCrypto,
    ),
  ),
)

const KeyCheckSchema = Schema.Struct({
  k: Schema.String,
})

const STRICT_PG_POLICY: BudgetPolicy = {
  changeRequestCapMicroCents: 600,
  organizationRollingCapMicroCents: 2_000,
  installationRollingCapMicroCents: 2_000,
  rollingWindowMs: DEFAULT_ORG_BUDGET_WINDOW_MS,
  maxActiveExecutionMs: DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  maxChallengeRounds: 2,
  requireApprovalForForkPr: true,
  requireApprovalForFirstTimeContributor: true,
}

const extractError = <A, E extends { readonly _tag: string }>(
  exit: Exit.Exit<A, E>,
): E | undefined => {
  if (Exit.isSuccess(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success
  }
  return undefined
}

describe('Real PostgreSQL 17 Phase 2A Budget Concurrency, Deadlock-Freedom, Fencing & RLS', () => {
  layer(OptionalVerifierLedgerPostgresLayer, { excludeTestServices: true })(
    (it) => {
      it.effect(
        'Given a real PostgreSQL 17 database with a 600 micro-cent CR cap, When 6 concurrent reservations race and concurrent reserve+settle execute across two CRs in the same org, Then zero deadlocks occur, exact cap enforcement rejects 4 with change_request_cap_exceeded, and active-time overshoot clamps cleanly',
        () =>
          runEffectScenario(({ given, when, then }) =>
            Effect.gen(function* () {
              const maybePg = yield* given(
                'optional real PostgreSQL 17 Phase 2 handles',
                OptionalVerifierLedgerPostgres,
              )

              const outcome = yield* when(
                'racing 6 reservations on CR-1, running concurrent settle on CR-1 alongside reserves on CR-2 (verifying zero AB-BA deadlocks), and clamping an overshooting active-time slice',
                Match.value(maybePg).pipe(
                  Match.when(Option.isNone, () =>
                    Effect.succeed({ skipped: true as const }),
                  ),
                  Match.when(Option.isSome, ({ value: pg }) =>
                    Effect.gen(function* () {
                      const random = yield* SecureRandom.SecureRandom
                      const suffix = yield* random.uuidV7()
                      const orgId = OrganizationId.make(`org_p2_race_${suffix}`)
                      const installId = InstallationId.make('9101')
                      const crKey1 = makeChangeRequestKey({
                        organizationId: orgId,
                        installationId: installId,
                        repositoryNodeId: RepositoryNodeId.make(
                          `R_p2_${suffix}`,
                        ),
                        pullRequestNumber: PullRequestNumber.make(11),
                      })
                      const crKey2 = makeChangeRequestKey({
                        organizationId: orgId,
                        installationId: installId,
                        repositoryNodeId: RepositoryNodeId.make(
                          `R_p2_${suffix}`,
                        ),
                        pullRequestNumber: PullRequestNumber.make(12),
                      })

                      yield* initializeChangeRequestBudget({
                        organizationId: orgId,
                        installationId: installId,
                        changeRequestKey: crKey1,
                        prTrustOrigin: 'same_repo_member',
                        policy: STRICT_PG_POLICY,
                      })
                      yield* initializeChangeRequestBudget({
                        organizationId: orgId,
                        installationId: installId,
                        changeRequestKey: crKey2,
                        prTrustOrigin: 'same_repo_member',
                        policy: STRICT_PG_POLICY,
                      })

                      const attempts = [1, 2, 3, 4, 5, 6] as const
                      const exits = yield* Effect.forEach(
                        attempts,
                        (idx) =>
                          Effect.exit(
                            reserveVerificationBudget({
                              organizationId: orgId,
                              installationId: installId,
                              changeRequestKey: crKey1,
                              attemptId: AttemptId.make(
                                `att_race_${idx}_${suffix}`,
                              ),
                              kind: 'llm_derivation',
                              worstCaseMicroCents: 250,
                              policy: STRICT_PG_POLICY,
                            }),
                          ),
                        { concurrency: 'unbounded' },
                      )

                      const winners: Array<BudgetReservationRecord> = []
                      const failureReasons: Array<string> = []
                      for (const exit of exits) {
                        if (Exit.isSuccess(exit)) {
                          winners.push(exit.value)
                        } else {
                          const err = extractError(exit)
                          if (err?._tag === 'BudgetDeniedError') {
                            failureReasons.push(err.reason)
                          } else {
                            failureReasons.push(err?._tag ?? 'unknown')
                          }
                        }
                      }

                      // Run concurrent settlements on CR-1 alongside new reserves on CR-2
                      // sharing the same (org, inst:9101) ledgers to prove zero AB-BA deadlocks.
                      const [firstWinner, secondWinner] = winners
                      const settleFirst = Match.value(firstWinner).pipe(
                        Match.when(undefined, () => Effect.void),
                        Match.orElse((winner) =>
                          settleVerificationBudget({
                            organizationId: orgId,
                            changeRequestKey: crKey1,
                            reservationId: winner.reservationId,
                            mode: 'cancelled',
                          }),
                        ),
                      )
                      const settleSecond = Match.value(secondWinner).pipe(
                        Match.when(undefined, () => Effect.void),
                        Match.orElse((winner) =>
                          settleVerificationBudget({
                            organizationId: orgId,
                            changeRequestKey: crKey1,
                            reservationId: winner.reservationId,
                            mode: 'completed',
                            confirmedActualMicroCents: 100,
                          }),
                        ),
                      )
                      const concurrentWork = yield* Effect.all(
                        [
                          settleFirst,
                          settleSecond,
                          reserveVerificationBudget({
                            organizationId: orgId,
                            installationId: installId,
                            changeRequestKey: crKey2,
                            attemptId: AttemptId.make(`att_cr2_a_${suffix}`),
                            kind: 'llm_adaptation',
                            worstCaseMicroCents: 100,
                            policy: STRICT_PG_POLICY,
                          }),
                          reserveVerificationBudget({
                            organizationId: orgId,
                            installationId: installId,
                            changeRequestKey: crKey2,
                            attemptId: AttemptId.make(`att_cr2_b_${suffix}`),
                            kind: 'sandbox_execution',
                            worstCaseMicroCents: 100,
                            policy: STRICT_PG_POLICY,
                          }),
                        ],
                        { concurrency: 'unbounded' },
                      )

                      const slice = yield* recordActiveExecutionSlice({
                        organizationId: orgId,
                        changeRequestKey: crKey1,
                        deltaActiveMs: 120_000,
                      })
                      const overshootExit = yield* Effect.exit(
                        recordActiveExecutionSlice({
                          organizationId: orgId,
                          changeRequestKey: crKey1,
                          deltaActiveMs: DEFAULT_MAX_ACTIVE_EXECUTION_MS,
                        }),
                      )
                      const finalBudget =
                        yield* pg.store.getChangeRequestBudget({
                          organizationId: orgId,
                          changeRequestKey: crKey1,
                        })
                      return {
                        skipped: false as const,
                        winners,
                        failureReasons,
                        concurrentWorkCount: concurrentWork.length,
                        slice,
                        overshootErr: extractError(overshootExit),
                        finalBudget,
                      }
                    }).pipe(
                      Effect.provideService(VerifierLedgerStore, pg.store),
                    ),
                  ),
                  Match.exhaustive,
                ),
              )

              yield* then(
                'exactly 2 win, all 4 rejections are change_request_cap_exceeded, concurrent settle+reserve completes with zero deadlocks, spent is 350 / reserved 0, and active time clamps to maxActiveExecutionMs',
                Effect.sync(() => {
                  if (outcome.skipped) {
                    expect(outcome.skipped).toBe(true)
                    return
                  }
                  expect(outcome.winners.length).toBe(2)
                  expect(outcome.failureReasons).toEqual([
                    'change_request_cap_exceeded',
                    'change_request_cap_exceeded',
                    'change_request_cap_exceeded',
                    'change_request_cap_exceeded',
                  ])
                  expect(outcome.concurrentWorkCount).toBe(4)
                  expect(outcome.slice.activeExecutionMs).toBe(120_000)
                  expect(outcome.overshootErr?._tag).toBe('BudgetDeniedError')
                  if (outcome.overshootErr?._tag === 'BudgetDeniedError') {
                    expect(outcome.overshootErr.reason).toBe(
                      'active_time_exceeded',
                    )
                  }
                  expect(Option.isSome(outcome.finalBudget)).toBe(true)
                  if (Option.isSome(outcome.finalBudget)) {
                    expect(outcome.finalBudget.value.spentMicroCents).toBe(350)
                    expect(outcome.finalBudget.value.reservedMicroCents).toBe(0)
                    expect(outcome.finalBudget.value.activeExecutionMs).toBe(
                      DEFAULT_MAX_ACTIVE_EXECUTION_MS,
                    )
                  }
                }),
              )
            }),
          ),
      )

      it.effect(
        'Given least-privilege patchplane_app on real PostgreSQL 17, When org A creates check sets, challenges, and concurrent reports, Then org B sees zero rows across Phase 2 tables via FORCE RLS, UPDATE and DELETE on append-only tables fail, and monotonic report fencing rejects stale versions',
        () =>
          runEffectScenario(({ given, when, then }) =>
            Effect.gen(function* () {
              const maybePg = yield* given(
                'optional real PostgreSQL 17 Phase 2 handles',
                OptionalVerifierLedgerPostgres,
              )

              const outcome = yield* when(
                'org A seeds check sets, challenge lineage, artifacts, and concurrent report projections while org B queries all Phase 2 tables under FORCE RLS, UPDATE/DELETE on immutable tables are attempted, and forge publications race v2 before v1',
                Match.value(maybePg).pipe(
                  Match.when(Option.isNone, () =>
                    Effect.succeed({ skipped: true as const }),
                  ),
                  Match.when(Option.isSome, ({ value: pg }) =>
                    Effect.gen(function* () {
                      const random = yield* SecureRandom.SecureRandom
                      const suffix = yield* random.uuidV7()
                      const orgA = OrganizationId.make(`org_p2_a_${suffix}`)
                      const orgB = OrganizationId.make(`org_p2_b_${suffix}`)
                      const installId = InstallationId.make('9102')
                      const crKeyA = makeChangeRequestKey({
                        organizationId: orgA,
                        installationId: installId,
                        repositoryNodeId: RepositoryNodeId.make(
                          `R_p2a_${suffix}`,
                        ),
                        pullRequestNumber: PullRequestNumber.make(21),
                      })
                      const baseSha = CommitSha.make(
                        '1111111111111111111111111111111111111111',
                      )
                      const headSha = CommitSha.make(
                        '2222222222222222222222222222222222222222',
                      )
                      const nowMs = yield* Clock.currentTimeMillis

                      yield* initializeChangeRequestBudget({
                        organizationId: orgA,
                        installationId: installId,
                        changeRequestKey: crKeyA,
                        prTrustOrigin: 'same_repo_member',
                        policy: STRICT_PG_POLICY,
                      })
                      const oracle = {
                        oracleId: 'o_pg_1',
                        kind: 'equals' as const,
                        expectedValueDigest: sha256Hex('pg-oracle'),
                        isNegativeControl: false,
                      }
                      const intentId = CheckIntentId.make('intent_pg_1')
                      const frozen = yield* freezePhase1CheckIntents({
                        requirementVersion: 1,
                        baseSha,
                        intents: [
                          {
                            intentId,
                            requirementVersion: 1,
                            title: 'PG verifier check',
                            oracles: [oracle],
                            isRegressionCheck: true,
                          },
                        ],
                        sawCandidateDiff: false,
                        sawGitHistory: false,
                        sawAgentTranscript: false,
                        sawPrNarrative: false,
                      })
                      const sealed = yield* validateAndSealAdaptedCheckSet({
                        organizationId: orgA,
                        changeRequestKey: crKeyA,
                        candidateSha: headSha,
                        candidateTarballSha256: sha256Hex('pg-tarball'),
                        frozenSet: frozen,
                        adaptedBindings: [
                          {
                            intentId,
                            targetPath: 'tests/pg.test.ts',
                            entrypoint: 'pgCheck',
                            preservedOracles: [oracle],
                            sourceCodeDigest: sha256Hex('pg-test-src'),
                          },
                        ],
                        phase2SawGitHistory: false,
                        phase2SawPrNarrative: false,
                      })
                      const regenerated = yield* validateAndSealAdaptedCheckSet(
                        {
                          organizationId: orgA,
                          changeRequestKey: crKeyA,
                          candidateSha: headSha,
                          candidateTarballSha256: sha256Hex('pg-tarball'),
                          frozenSet: frozen,
                          adaptedBindings: [
                            {
                              intentId,
                              targetPath: 'tests/pg-v2.test.ts',
                              entrypoint: 'pgCheckV2',
                              preservedOracles: [oracle],
                              sourceCodeDigest: sha256Hex('pg-test-src-v2'),
                            },
                          ],
                          phase2SawGitHistory: false,
                          phase2SawPrNarrative: false,
                          challengeParentDigest: sealed.checkSet.digest,
                          challengeReason:
                            'Refine brittle selector without weakening oracle',
                        },
                      )
                      const challenge = yield* recordDerivedCheckChallenge({
                        organizationId: orgA,
                        changeRequestKey: crKeyA,
                        priorCheckSetDigest: sealed.checkSet.digest,
                        priorOutcome: 'failed',
                        reason:
                          'Refine brittle selector without weakening oracle',
                        regeneratedCheckSetDigest: regenerated.checkSet.digest,
                        isRegressionCheck: true,
                        regeneratedBaseOutcome: 'fail',
                        challengedByUserId: UserId.make('usr_pg_maintainer'),
                      })
                      const artifactId = ArtifactId.make(`art_pg_${suffix}`)
                      yield* pg.store.upsertReportArtifact({
                        organizationId: orgA,
                        changeRequestKey: crKeyA,
                        artifact: {
                          artifactId,
                          label: 'supervisor-log',
                          sha256: sha256Hex('pg-log-bytes'),
                          byteSize: 1024,
                          availability: 'available',
                          assuranceClass:
                            'executed_in_candidate_controlled_runtime',
                          producerAttribution: 'patchplane-verifier',
                          expiresAtMs: nowMs + 604_800_000,
                        },
                        nowMs,
                      })
                      const judged = yield* judgeExecutionFromSupervisor({
                        checkResults: [
                          {
                            intentId,
                            observedOutcome: 'pass',
                            baseOutcome: 'fail',
                            isRegressionCheck: true,
                            artifactDigests: [sha256Hex('pg-log-bytes')],
                          },
                        ],
                        canaryResults: [
                          {
                            canaryId: 'canary_pg',
                            expectedOutcome: 'fail',
                            observedOutcome: 'fail',
                          },
                        ],
                      })

                      // Run 2 concurrent projections to verify FOR UPDATE serialization allocates v1 and v2 cleanly
                      const [projA, projB] = yield* Effect.all(
                        [
                          projectAndPersistPatchReport({
                            organizationId: orgA,
                            changeRequestKey: crKeyA,
                            attemptId: AttemptId.make(`att_pg_a_${suffix}`),
                            attemptGeneration: 1,
                            headSha,
                            tarballSha256: sha256Hex('pg-tarball'),
                            judged,
                            waivedRequirementsCount: 0,
                            derivedCheckSetDigest: regenerated.checkSet.digest,
                            informationFlow: regenerated.informationFlow,
                            untrustedTitle: 'PG Phase 2A report A',
                            untrustedSummary: 'Demonstrated on PG17',
                          }),
                          projectAndPersistPatchReport({
                            organizationId: orgA,
                            changeRequestKey: crKeyA,
                            attemptId: AttemptId.make(`att_pg_b_${suffix}`),
                            attemptGeneration: 2,
                            headSha,
                            tarballSha256: sha256Hex('pg-tarball'),
                            judged,
                            waivedRequirementsCount: 0,
                            derivedCheckSetDigest: regenerated.checkSet.digest,
                            informationFlow: regenerated.informationFlow,
                            untrustedTitle: 'PG Phase 2A report B',
                            untrustedSummary: 'Demonstrated on PG17',
                          }),
                        ],
                        { concurrency: 'unbounded' },
                      )
                      const reportV3 = yield* reprojectReportOnArtifactExpiry({
                        organizationId: orgA,
                        changeRequestKey: crKeyA,
                        artifactId,
                      })

                      const crossTenantRows = yield* withTenantTransaction({
                        sql: pg.sql,
                        organizationId: orgB,
                        effect: Effect.all(
                          {
                            budgets: SqlSchema.findAll({
                              Request: Schema.Void,
                              Result: KeyCheckSchema,
                              execute: () =>
                                pg.sql`SELECT change_request_key AS k FROM change_request_budgets`,
                            })(undefined),
                            checkSets: SqlSchema.findAll({
                              Request: Schema.Void,
                              Result: KeyCheckSchema,
                              execute: () =>
                                pg.sql`SELECT check_set_id AS k FROM derived_check_sets`,
                            })(undefined),
                            challenges: SqlSchema.findAll({
                              Request: Schema.Void,
                              Result: KeyCheckSchema,
                              execute: () =>
                                pg.sql`SELECT challenge_id AS k FROM derived_check_challenges`,
                            })(undefined),
                            reports: SqlSchema.findAll({
                              Request: Schema.Void,
                              Result: KeyCheckSchema,
                              execute: () =>
                                pg.sql`SELECT report_id AS k FROM patch_reports`,
                            })(undefined),
                            artifacts: SqlSchema.findAll({
                              Request: Schema.Void,
                              Result: KeyCheckSchema,
                              execute: () =>
                                pg.sql`SELECT artifact_id AS k FROM report_artifacts`,
                            })(undefined),
                          },
                          { concurrency: 1 },
                        ),
                      })

                      const deleteChallengeExit = yield* Effect.exit(
                        withTenantTransaction({
                          sql: pg.sql,
                          organizationId: orgA,
                          effect: pg.sql`
                          DELETE FROM derived_check_challenges
                          WHERE challenge_id = ${challenge.challengeId}
                        `,
                        }),
                      )
                      const updateChallengeExit = yield* Effect.exit(
                        withTenantTransaction({
                          sql: pg.sql,
                          organizationId: orgA,
                          effect: pg.sql`
                          UPDATE derived_check_challenges
                          SET reason = 'tampered'
                          WHERE challenge_id = ${challenge.challengeId}
                        `,
                        }),
                      )
                      const updateReportExit = yield* Effect.exit(
                        withTenantTransaction({
                          sql: pg.sql,
                          organizationId: orgA,
                          effect: pg.sql`
                          UPDATE patch_reports
                          SET outcome = 'passed'
                          WHERE report_id = ${projA.reportId}
                        `,
                        }),
                      )

                      const pubV3 = yield* publishPatchReportFenced({
                        organizationId: orgA,
                        changeRequestKey: crKeyA,
                        targetKind: 'pr_comment',
                        externalId: 'comment_100',
                        reportVersion: 3,
                      })

                      const stalePubV1 = yield* Effect.exit(
                        publishPatchReportFenced({
                          organizationId: orgA,
                          changeRequestKey: crKeyA,
                          targetKind: 'pr_comment',
                          externalId: 'comment_100',
                          reportVersion: 1,
                        }),
                      )

                      return {
                        skipped: false as const,
                        versions: Arr.sort(
                          [projA.reportVersion, projB.reportVersion],
                          Order.Number,
                        ),
                        reportV3,
                        crossTenantRows,
                        deleteChallengeExit,
                        updateChallengeExit,
                        updateReportExit,
                        pubV3,
                        staleErr: extractError(stalePubV1),
                      }
                    }).pipe(
                      Effect.provideService(VerifierLedgerStore, pg.store),
                    ),
                  ),
                  Match.exhaustive,
                ),
              )

              yield* then(
                'concurrent projections serialize to [1, 2] -> expiry v3, org B sees zero rows across all 5 Phase 2 tables, UPDATE/DELETE on append-only tables fail, and stale v1 fails with ReportPublicationFenceError',
                Effect.sync(() => {
                  if (outcome.skipped) {
                    expect(outcome.skipped).toBe(true)
                    return
                  }
                  expect(outcome.versions).toEqual([1, 2])
                  expect(outcome.crossTenantRows).toEqual({
                    budgets: [],
                    checkSets: [],
                    challenges: [],
                    reports: [],
                    artifacts: [],
                  })
                  expect(Exit.isFailure(outcome.deleteChallengeExit)).toBe(true)
                  expect(Exit.isFailure(outcome.updateChallengeExit)).toBe(true)
                  expect(Exit.isFailure(outcome.updateReportExit)).toBe(true)
                  expect(Option.isSome(outcome.reportV3)).toBe(true)
                  if (Option.isSome(outcome.reportV3)) {
                    expect(outcome.reportV3.value.reportVersion).toBe(3)
                    expect(
                      outcome.reportV3.value.artifacts[0]?.availability,
                    ).toBe('expired')
                  }
                  expect(outcome.pubV3.publishedReportVersion).toBe(3)
                  expect(outcome.staleErr?._tag).toBe(
                    'ReportPublicationFenceError',
                  )
                }),
              )
            }),
          ),
      )
    },
  )
})
