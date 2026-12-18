import { BunFileSystem, BunPath } from '@effect/platform-bun'
import { expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { SqlClient, SqlSchema } from 'effect/sql'
import { runEffectScenario } from '@patchplane/testing'
import {
  DeviceVerificationStateStore,
  type DeviceVerificationStateStoreShape,
} from '../../packages/core/src/ports/DeviceRunnerPort.ts'
import {
  MeteringStateStore,
  type MeteringStateStoreShape,
} from '../../packages/core/src/ports/MeteringGatewayPort.ts'
import {
  WorkflowQueueLedgerPort,
  type WorkflowQueueLedgerPortShape,
} from '../../packages/core/src/ports/WorkflowQueueLedgerPort.ts'
import { sha256Hex } from '../../packages/domain/src/authority.ts'
import {
  AttemptId,
  CommitSha,
  DeviceDispatchId,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PullRequestNumber,
  QueueEntryId,
  RedemptionNonceId,
  RepositoryNodeId,
  SandboxId,
  VirtualKeyId,
} from '../../packages/domain/src/ids.ts'
import { ExecutionStoresPgLive } from '../../packages/plugins/src/postgres/execution-stores-pg.ts'
import { makePostgresSqlClientLayer } from '../../packages/plugins/src/postgres/pg-client.ts'
import { withTenantTransaction } from '../../packages/plugins/src/postgres/rls.ts'
import {
  AUTHORITY_MIGRATION_PATH,
  EXECUTION_STORES_MIGRATION_PATH,
  VERIFIER_LEDGER_MIGRATION_PATH,
} from '../../packages/plugins/src/postgres/schema-manifest.ts'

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

interface ExecutionStoresPgHandles {
  readonly sql: SqlClient.SqlClient
  readonly queueLedger: WorkflowQueueLedgerPortShape
  readonly meteringStore: MeteringStateStoreShape
  readonly deviceStore: DeviceVerificationStateStoreShape
}

class OptionalExecutionStoresPostgres extends Context.Service<
  OptionalExecutionStoresPostgres,
  Option.Option<ExecutionStoresPgHandles>
>()(
  'patchplane-monorepo/tests/integration/postgres-execution-stores.test/OptionalExecutionStoresPostgres',
) {}

const OptionalExecutionStoresPostgresLayer = Layer.effect(
  OptionalExecutionStoresPostgres,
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
              applicationName: 'patchplane-phase2b-pg-migrate',
            }),
          )
          const adminSql = Context.get(adminServices, SqlClient.SqlClient)
          const checkTables = SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({
              hasPhase1: Schema.Boolean,
              hasPhase2: Schema.Boolean,
              hasPhase2b: Schema.Boolean,
            }),
            execute: () => adminSql`
              SELECT
                to_regclass('public.organizations') IS NOT NULL AS "hasPhase1",
                to_regclass('public.change_request_budgets') IS NOT NULL AS "hasPhase2",
                to_regclass('public.device_redemption_nonces') IS NOT NULL AS "hasPhase2b"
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
          if (!status.hasPhase2b) {
            const ddl2b = yield* fs.readFileString(
              path.join(
                path.resolve(rootPath),
                EXECUTION_STORES_MIGRATION_PATH,
              ),
            )
            yield* adminSql.unsafe(ddl2b)
          }

          const appPgLayer = ExecutionStoresPgLive.pipe(
            Layer.provideMerge(
              makePostgresSqlClientLayer({
                url,
                ssl,
                maxConnections: 8,
                applicationName: 'patchplane-execution-stores-pg-test',
              }),
            ),
            Layer.provide(SecureRandom.layerWebCrypto),
          )
          const services = yield* Layer.build(appPgLayer)
          return Option.some<ExecutionStoresPgHandles>({
            sql: Context.get(services, SqlClient.SqlClient),
            queueLedger: Context.get(services, WorkflowQueueLedgerPort),
            meteringStore: Context.get(services, MeteringStateStore),
            deviceStore: Context.get(services, DeviceVerificationStateStore),
          })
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

const seedTenantChangeRequest = (input: {
  readonly sql: SqlClient.SqlClient
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly pullRequestNumber: PullRequestNumber
  readonly nowMs: number
}) => {
  const changeRequestKey = makeChangeRequestKey({
    organizationId: input.organizationId,
    installationId: input.installationId,
    repositoryNodeId: input.repositoryNodeId,
    pullRequestNumber: input.pullRequestNumber,
  })
  return withTenantTransaction({
    sql: input.sql,
    organizationId: input.organizationId,
    effect: Effect.gen(function* () {
      yield* input.sql`
        INSERT INTO organizations (organization_id, created_at_ms)
        VALUES (${input.organizationId}, ${input.nowMs})
        ON CONFLICT (organization_id) DO NOTHING
      `
      yield* input.sql`
        INSERT INTO change_requests (
          organization_id,
          change_request_key,
          installation_id,
          repository_node_id,
          pull_request_number,
          decision_version,
          updated_at_ms
        )
        VALUES (
          ${input.organizationId},
          ${changeRequestKey},
          ${input.installationId},
          ${input.repositoryNodeId},
          ${input.pullRequestNumber},
          1,
          ${input.nowMs}
        )
        ON CONFLICT (organization_id, change_request_key) DO NOTHING
      `
      return changeRequestKey
    }),
  })
}

layer(OptionalExecutionStoresPostgresLayer)(
  'Real PostgreSQL 17 Execution Stores & FORCE RLS Scenarios',
  (it) => {
    it.effect(
      'Given real Postgres 17 with FORCE RLS, When WorkflowQueueLedgerPgLive records offers, dead-letters, escalations, and sandbox quarantines, Then lifecycle transitions persist and Tenant B cannot see Tenant A rows',
      () =>
        Effect.gen(function* () {
          const maybePg = yield* OptionalExecutionStoresPostgres
          if (Option.isNone(maybePg)) {
            return
          }
          const pg = maybePg.value
          yield* runEffectScenario(({ given, when, then }) =>
            Effect.gen(function* () {
              const fixture = yield* given(
                'two isolated tenants (A and B) seeded on real PostgreSQL 17',
                Effect.gen(function* () {
                  const random = yield* SecureRandom.SecureRandom
                  const runTag = yield* random.uuidV7()
                  const nowMs = yield* Clock.currentTimeMillis
                  const orgA = OrganizationId.make(`org_2b_a_${runTag}`)
                  const orgB = OrganizationId.make(`org_2b_b_${runTag}`)
                  const crA = yield* seedTenantChangeRequest({
                    sql: pg.sql,
                    organizationId: orgA,
                    installationId: InstallationId.make('77001'),
                    repositoryNodeId: RepositoryNodeId.make('R_2b_a'),
                    pullRequestNumber: PullRequestNumber.make(11),
                    nowMs,
                  })
                  yield* seedTenantChangeRequest({
                    sql: pg.sql,
                    organizationId: orgB,
                    installationId: InstallationId.make('77002'),
                    repositoryNodeId: RepositoryNodeId.make('R_2b_b'),
                    pullRequestNumber: PullRequestNumber.make(12),
                    nowMs,
                  })
                  return {
                    orgA,
                    orgB,
                    crA,
                    entryId: QueueEntryId.make(`q_${runTag}`),
                    sandboxId: SandboxId.make(`sbx_${runTag}`),
                    attemptId: AttemptId.make(`att_${runTag}`),
                    nowMs,
                  }
                }),
              )

              const outcome = yield* when(
                'Tenant A offers, reconciles stale offer, dead-letters, escalates, and quarantines a sandbox while Tenant B queries',
                Effect.gen(function* () {
                  yield* pg.queueLedger.recordQueueOffer({
                    entryId: fixture.entryId,
                    queueName: 'patchplane.verification.attempts',
                    organizationId: fixture.orgA,
                    changeRequestKey: fixture.crA,
                    referenceId: fixture.attemptId,
                    nowMs: fixture.nowMs,
                  })
                  const staleForA = yield* pg.queueLedger.listStaleOffers({
                    organizationId: fixture.orgA,
                    staleBeforeMs: fixture.nowMs + 10_000,
                  })
                  const staleForB = yield* pg.queueLedger.listStaleOffers({
                    organizationId: fixture.orgB,
                    staleBeforeMs: fixture.nowMs + 10_000,
                  })
                  yield* pg.queueLedger.markQueueDeadLettered({
                    organizationId: fixture.orgA,
                    entryId: fixture.entryId,
                    attempts: 2,
                    failureTag: 'unexpected_defect',
                    nowMs: fixture.nowMs + 1_000,
                  })
                  const unescalatedBefore =
                    yield* pg.queueLedger.listUnescalatedDeadLetters({
                      organizationId: fixture.orgA,
                    })
                  yield* pg.queueLedger.markDeadLetterEscalated({
                    organizationId: fixture.orgA,
                    entryId: fixture.entryId,
                    nowMs: fixture.nowMs + 2_000,
                  })
                  const unescalatedAfter =
                    yield* pg.queueLedger.listUnescalatedDeadLetters({
                      organizationId: fixture.orgA,
                    })

                  yield* pg.queueLedger.recordSandboxQuarantine({
                    sandboxId: fixture.sandboxId,
                    provider: 'daytona',
                    organizationId: fixture.orgA,
                    changeRequestKey: fixture.crA,
                    attemptId: fixture.attemptId,
                    lastObservedState: 'destroying',
                    reason: 'cleanup_timeout_exceeded',
                    quarantinedAtMs: fixture.nowMs + 3_000,
                  })
                  const quarantinedA =
                    yield* pg.queueLedger.isSandboxQuarantined({
                      organizationId: fixture.orgA,
                      sandboxId: fixture.sandboxId,
                    })
                  const quarantinedB =
                    yield* pg.queueLedger.isSandboxQuarantined({
                      organizationId: fixture.orgB,
                      sandboxId: fixture.sandboxId,
                    })
                  const listA = yield* pg.queueLedger.listQuarantinedSandboxes({
                    organizationId: fixture.orgA,
                  })
                  const listB = yield* pg.queueLedger.listQuarantinedSandboxes({
                    organizationId: fixture.orgB,
                  })

                  return {
                    staleForA,
                    staleForB,
                    unescalatedBefore,
                    unescalatedAfter,
                    quarantinedA,
                    quarantinedB,
                    listA,
                    listB,
                  }
                }),
              )

              yield* then(
                'every Tenant A state transition persists accurately and Tenant B sees zero rows under FORCE RLS',
                Effect.sync(() => {
                  expect(outcome.staleForA.length).toBe(1)
                  expect(outcome.staleForB.length).toBe(0)
                  expect(outcome.unescalatedBefore.length).toBe(1)
                  expect(outcome.unescalatedBefore[0]?.failureTag).toBe(
                    'unexpected_defect',
                  )
                  expect(outcome.unescalatedAfter.length).toBe(0)
                  expect(outcome.quarantinedA).toBe(true)
                  expect(outcome.quarantinedB).toBe(false)
                  expect(outcome.listA.length).toBe(1)
                  expect(outcome.listB.length).toBe(0)
                }),
              )
            }),
          )
        }),
    )

    it.effect(
      'Given real Postgres 17 with FORCE RLS, When concurrent MCP Stop bursts and device-verification one-time nonce redemptions race, Then FOR UPDATE enforces exact quota caps and single-use atomic nonce consumption',
      () =>
        Effect.gen(function* () {
          const maybePg = yield* OptionalExecutionStoresPostgres
          if (Option.isNone(maybePg)) {
            return
          }
          const pg = maybePg.value
          yield* runEffectScenario(({ given, when, then }) =>
            Effect.gen(function* () {
              const fixture = yield* given(
                'two tenants seeded with a virtual key, device verification dispatch, and one-time redemption nonce',
                Effect.gen(function* () {
                  const random = yield* SecureRandom.SecureRandom
                  const runTag = yield* random.uuidV7()
                  const nowMs = yield* Clock.currentTimeMillis
                  const orgA = OrganizationId.make(`org_2b_race_a_${runTag}`)
                  const orgB = OrganizationId.make(`org_2b_race_b_${runTag}`)
                  const crA = yield* seedTenantChangeRequest({
                    sql: pg.sql,
                    organizationId: orgA,
                    installationId: InstallationId.make('77101'),
                    repositoryNodeId: RepositoryNodeId.make('R_2b_race_a'),
                    pullRequestNumber: PullRequestNumber.make(21),
                    nowMs,
                  })
                  yield* seedTenantChangeRequest({
                    sql: pg.sql,
                    organizationId: orgB,
                    installationId: InstallationId.make('77102'),
                    repositoryNodeId: RepositoryNodeId.make('R_2b_race_b'),
                    pullRequestNumber: PullRequestNumber.make(22),
                    nowMs,
                  })
                  const attemptId = AttemptId.make(`att_race_${runTag}`)
                  const virtualKeyId = VirtualKeyId.make(`vk_${runTag}`)
                  const dispatchId = DeviceDispatchId.make(`dvd_${runTag}`)
                  const nonceId = RedemptionNonceId.make(`dvn_${runTag}`)
                  const secretHash = sha256Hex(`vk-secret-${runTag}`)
                  const apkSha256 = sha256Hex(`apk-${runTag}`)
                  const driverSha256 = sha256Hex(`driver-${runTag}`)
                  return {
                    orgA,
                    orgB,
                    crA,
                    attemptId,
                    virtualKeyId,
                    dispatchId,
                    nonceId,
                    secretHash,
                    apkSha256,
                    driverSha256,
                    nowMs,
                  }
                }),
              )

              const outcome = yield* when(
                'virtual keys are saved and revoked, 6 concurrent MCP Stop requests race against cap=3, and wrong-purpose / oversized / 5-way concurrent nonce redemptions execute',
                Effect.gen(function* () {
                  yield* pg.meteringStore.saveVirtualKey({
                    record: {
                      virtualKeyId: fixture.virtualKeyId,
                      organizationId: fixture.orgA,
                      changeRequestKey: fixture.crA,
                      attemptId: fixture.attemptId,
                      issuedAtMs: fixture.nowMs,
                      expiresAtMs: fixture.nowMs + 60_000,
                    },
                    secretHash: fixture.secretHash,
                  })
                  const keyVisibleToB = yield* pg.meteringStore.getVirtualKey({
                    organizationId: fixture.orgB,
                    virtualKeyId: fixture.virtualKeyId,
                  })
                  const revokedFirst =
                    yield* pg.meteringStore.revokeVirtualKeysForAttempt({
                      organizationId: fixture.orgA,
                      attemptId: fixture.attemptId,
                      revokedAtMs: fixture.nowMs + 500,
                    })
                  const revokedSecond =
                    yield* pg.meteringStore.revokeVirtualKeysForAttempt({
                      organizationId: fixture.orgA,
                      attemptId: fixture.attemptId,
                      revokedAtMs: fixture.nowMs + 600,
                    })

                  const stopBurst = yield* Effect.forEach(
                    [1, 2, 3, 4, 5, 6],
                    () =>
                      pg.meteringStore.tryConsumeMcpStopQuota({
                        organizationId: fixture.orgA,
                        changeRequestKey: fixture.crA,
                        nowMs: fixture.nowMs + 1_000,
                        windowMs: 60_000,
                        maxRequests: 3,
                      }),
                    { concurrency: 'unbounded' },
                  )

                  yield* pg.deviceStore.saveDispatchRecord({
                    dispatchId: fixture.dispatchId,
                    organizationId: fixture.orgA,
                    changeRequestKey: fixture.crA,
                    attemptId: fixture.attemptId,
                    targetRepoVisibility: 'public',
                    runnerRepoIsDedicatedPrivate: true,
                    workflowId: 'android-device-kvm.yml',
                    dispatchedDefaultBranchSha: CommitSha.make(
                      '1111111111111111111111111111111111111111',
                    ),
                    attemptNonce: Str.repeat(40)('a'),
                    apkSha256: fixture.apkSha256,
                    driverSha256: fixture.driverSha256,
                    dispatchedAtMs: fixture.nowMs,
                  })
                  const bindFirst = yield* pg.deviceStore.bindWorkflowRunIdOnce(
                    {
                      organizationId: fixture.orgA,
                      dispatchId: fixture.dispatchId,
                      workflowRunId: 900_001,
                    },
                  )
                  const bindSecond =
                    yield* pg.deviceStore.bindWorkflowRunIdOnce({
                      organizationId: fixture.orgA,
                      dispatchId: fixture.dispatchId,
                      workflowRunId: 900_002,
                    })

                  yield* pg.deviceStore.saveRedemptionNonce({
                    nonceId: fixture.nonceId,
                    organizationId: fixture.orgA,
                    dispatchId: fixture.dispatchId,
                    attemptId: fixture.attemptId,
                    purpose: 'download_apk',
                    expectedSha256: fixture.apkSha256,
                    maxBytes: 1024,
                    issuedAtMs: fixture.nowMs,
                    expiresAtMs: fixture.nowMs + 60_000,
                  })

                  const wrongPurpose =
                    yield* pg.deviceStore.consumeRedemptionNonceAtomic({
                      organizationId: fixture.orgA,
                      nonceId: fixture.nonceId,
                      expectedPurpose: 'download_driver',
                      nowMs: fixture.nowMs + 100,
                    })
                  const tooLarge =
                    yield* pg.deviceStore.consumeRedemptionNonceAtomic({
                      organizationId: fixture.orgA,
                      nonceId: fixture.nonceId,
                      expectedPurpose: 'download_apk',
                      payloadBytesLength: 4096,
                      nowMs: fixture.nowMs + 100,
                    })
                  const crossTenantNonce =
                    yield* pg.deviceStore.consumeRedemptionNonceAtomic({
                      organizationId: fixture.orgB,
                      nonceId: fixture.nonceId,
                      expectedPurpose: 'download_apk',
                      nowMs: fixture.nowMs + 100,
                    })
                  const nonceRace = yield* Effect.forEach(
                    [1, 2, 3, 4, 5],
                    () =>
                      pg.deviceStore.consumeRedemptionNonceAtomic({
                        organizationId: fixture.orgA,
                        nonceId: fixture.nonceId,
                        expectedPurpose: 'download_apk',
                        payloadBytesLength: 512,
                        nowMs: fixture.nowMs + 200,
                      }),
                    { concurrency: 'unbounded' },
                  )

                  const finalizeFirst =
                    yield* pg.deviceStore.finalizeDispatchCallbackOnce({
                      organizationId: fixture.orgA,
                      dispatchId: fixture.dispatchId,
                      finalizedAtMs: fixture.nowMs + 500,
                    })
                  const finalizeSecond =
                    yield* pg.deviceStore.finalizeDispatchCallbackOnce({
                      organizationId: fixture.orgA,
                      dispatchId: fixture.dispatchId,
                      finalizedAtMs: fixture.nowMs + 600,
                    })

                  return {
                    keyVisibleToB,
                    revokedFirst,
                    revokedSecond,
                    stopBurst,
                    bindFirst,
                    bindSecond,
                    wrongPurpose,
                    tooLarge,
                    crossTenantNonce,
                    nonceRace,
                    finalizeFirst,
                    finalizeSecond,
                  }
                }),
              )

              yield* then(
                'revocation is idempotent, exactly 3/6 concurrent stops succeed, wrong-purpose/oversized checks preserve the nonce, and exactly 1/5 concurrent redemptions consumes it',
                Effect.sync(() => {
                  expect(Option.isNone(outcome.keyVisibleToB)).toBe(true)
                  expect(outcome.revokedFirst).toBe(1)
                  expect(outcome.revokedSecond).toBe(0)

                  const allowedStops = Arr.filter(
                    outcome.stopBurst,
                    (r) => r.allowed,
                  )
                  const deniedStops = Arr.filter(
                    outcome.stopBurst,
                    (r) => !r.allowed,
                  )
                  expect(allowedStops.length).toBe(3)
                  expect(deniedStops.length).toBe(3)

                  expect(outcome.bindFirst).toBe(true)
                  expect(outcome.bindSecond).toBe(false)
                  expect(outcome.wrongPurpose.status).toBe('purpose_mismatch')
                  expect(outcome.tooLarge.status).toBe('payload_too_large')
                  expect(outcome.crossTenantNonce.status).toBe('not_found')

                  const consumedCount = Arr.filter(
                    outcome.nonceRace,
                    (r) => r.status === 'consumed',
                  ).length
                  const replayCount = Arr.filter(
                    outcome.nonceRace,
                    (r) => r.status === 'already_consumed',
                  ).length
                  expect(consumedCount).toBe(1)
                  expect(replayCount).toBe(4)

                  expect(outcome.finalizeFirst).toBe(true)
                  expect(outcome.finalizeSecond).toBe(false)
                }),
              )
            }),
          )
        }),
    )
  },
)
