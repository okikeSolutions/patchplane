import { BunFileSystem, BunPath } from '@effect/platform-bun'
import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { SqlClient, SqlSchema } from 'effect/sql'
import * as Str from 'effect/String'
import { runEffectScenario } from '@patchplane/testing'
import {
  AuthorityStore,
  type AuthorityStoreShape,
} from '../../packages/core/src/ports/AuthorityStore.ts'
import {
  LIVE_PERMISSION_MAX_AGE_MS,
  type StoredCommandRecord,
} from '../../packages/domain/src/authority.ts'
import {
  AttemptId,
  AuthorizationReceiptId,
  CommandId,
  CommitSha,
  DecisionId,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
} from '../../packages/domain/src/ids.ts'
import { AuthorityStorePgLive } from '../../packages/plugins/src/postgres/authority-store-pg.ts'
import { makePostgresSqlClientLayer } from '../../packages/plugins/src/postgres/pg-client.ts'
import { withTenantTransaction } from '../../packages/plugins/src/postgres/rls.ts'
import { PHASE1_MIGRATION_PATH } from '../../packages/plugins/src/postgres/schema-manifest.ts'

const REPO_ROOT_URL = new URL('../..', import.meta.url)

const TestDatabaseUrlConfig = Config.option(
  Config.Redacted('PATCHPLANE_TEST_DATABASE_URL'),
)

const TestDatabaseSslConfig = Config.Boolean(
  'PATCHPLANE_TEST_DATABASE_SSL',
).pipe(Config.withDefault(false))

interface TestPostgresHandles {
  readonly sql: SqlClient.SqlClient
  readonly store: AuthorityStoreShape
}

class OptionalTestPostgres extends Context.Service<
  OptionalTestPostgres,
  Option.Option<TestPostgresHandles>
>()(
  'patchplane-monorepo/tests/integration/postgres-authority-concurrency.test/OptionalTestPostgres',
) {}

const OptionalTestPostgresLayer = Layer.effect(
  OptionalTestPostgres,
  Effect.gen(function* () {
    const maybeUrl = yield* TestDatabaseUrlConfig
    const ssl = yield* TestDatabaseSslConfig
    return yield* Match.value(maybeUrl).pipe(
      Match.when(Option.isNone, () => Effect.succeedNone),
      Match.when(Option.isSome, ({ value: url }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const rootPath = yield* path.fromFileUrl(REPO_ROOT_URL)
          const ddl = yield* fs.readFileString(
            path.join(path.resolve(rootPath), PHASE1_MIGRATION_PATH),
          )
          const pgLayer = Layer.provideMerge(
            AuthorityStorePgLive,
            makePostgresSqlClientLayer({
              url,
              ssl,
              maxConnections: 8,
              applicationName: 'patchplane-pg-integration-test',
            }),
          )
          const services = yield* Layer.build(pgLayer)
          const sql = Context.get(services, SqlClient.SqlClient)
          const store = Context.get(services, AuthorityStore)
          const checkSchema = SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({ exists: Schema.Boolean }),
            execute: () =>
              sql`SELECT to_regclass('public.organizations') IS NOT NULL AS exists`,
          })
          const schemaCheck = yield* checkSchema(undefined)
          if (!schemaCheck.exists) {
            yield* sql.unsafe(ddl)
          }
          return Option.some<TestPostgresHandles>({ sql, store })
        }),
      ),
      Match.exhaustive,
    )
  }),
).pipe(Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)))

const OrgIdRowSchema = Schema.Struct({
  organization_id: Schema.String,
})

const makePendingCommand = (input: {
  readonly organizationId: OrganizationId
  readonly commandId: CommandId
  readonly decisionId: DecisionId
  readonly changeRequestKey: ReturnType<typeof makeChangeRequestKey>
  readonly actorUserId: UserId
  readonly nowMs: number
}): StoredCommandRecord => ({
  organizationId: input.organizationId,
  commandId: input.commandId,
  decisionId: input.decisionId,
  changeRequestKey: input.changeRequestKey,
  actionKind: 'requirement_approval',
  actor: {
    userId: input.actorUserId,
    organizationId: input.organizationId,
    surface: 'web_inbox',
  },
  expectedDecisionVersion: 0,
  proposalVersionDigest: Sha256Hex.make(Str.repeat(64)('a')),
  permissionLevel: 'maintain',
  permissionVerifiedAtMs: input.nowMs,
  status: 'queued',
  createdAtMs: input.nowMs,
})

const extractErrorTag = <E extends { readonly _tag: string }>(
  exit: Exit.Exit<unknown, E>,
): string | undefined => {
  if (!Exit.isFailure(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success._tag
  }
  return undefined
}

describe('PostgreSQL 17 real-database RLS and concurrency fencing (opt-in via PATCHPLANE_TEST_DATABASE_URL)', () => {
  layer(OptionalTestPostgresLayer)((it) => {
    it.effect(
      'Given a real PostgreSQL 17 database with FORCE ROW LEVEL SECURITY when queries execute across org boundaries or without SET LOCAL app.current_org_id then cross-tenant rows are completely invisible',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const maybePg = yield* given(
              'optional real PostgreSQL 17 test handles',
              OptionalTestPostgres,
            )

            const outcome = yield* when(
              'evaluating RLS isolation against PostgreSQL 17 or reporting opt-in skip',
              Match.value(maybePg).pipe(
                Match.when(Option.isNone, () =>
                  Effect.succeed({ skipped: true as const }),
                ),
                Match.when(Option.isSome, ({ value: { sql } }) =>
                  Effect.gen(function* () {
                    const orgA = OrganizationId.make('org_pg_rls_alpha')
                    const orgB = OrganizationId.make('org_pg_rls_beta')
                    const nowMs = 1_760_000_000_000

                    const findOrgById = SqlSchema.findAll({
                      Request: Schema.String,
                      Result: OrgIdRowSchema,
                      execute: (orgId) =>
                        sql`SELECT organization_id FROM organizations WHERE organization_id = ${orgId}`,
                    })

                    yield* withTenantTransaction({
                      sql,
                      organizationId: orgA,
                      effect: sql`
                        INSERT INTO organizations (organization_id, created_at_ms)
                        VALUES (${orgA}, ${nowMs})
                        ON CONFLICT (organization_id) DO NOTHING
                      `,
                    })
                    yield* withTenantTransaction({
                      sql,
                      organizationId: orgB,
                      effect: sql`
                        INSERT INTO organizations (organization_id, created_at_ms)
                        VALUES (${orgB}, ${nowMs})
                        ON CONFLICT (organization_id) DO NOTHING
                      `,
                    })

                    const crossTenantRows = yield* withTenantTransaction({
                      sql,
                      organizationId: orgA,
                      effect: findOrgById(orgB),
                    })
                    const unsetTenantRows = yield* findOrgById(orgA)

                    return {
                      skipped: false as const,
                      crossTenantCount: Arr.length(crossTenantRows),
                      unsetTenantCount: Arr.length(unsetTenantRows),
                    }
                  }),
                ),
                Match.exhaustive,
              ),
            )

            yield* then(
              'zero cross-tenant or unset-context rows are visible under FORCE RLS',
              Effect.sync(() => {
                if (outcome.skipped) {
                  expect(outcome.skipped).toBe(true)
                } else {
                  expect(outcome.crossTenantCount).toBe(0)
                  expect(outcome.unsetTenantCount).toBe(0)
                }
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given four concurrent decision commits and four concurrent attempt leases against real PostgreSQL 17 when raced on the same ChangeRequest then optimistic decision_version fencing and the active-attempt partial unique index each admit exactly one winner',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const maybePg = yield* given(
              'optional real PostgreSQL 17 test handles',
              OptionalTestPostgres,
            )

            const outcome = yield* when(
              'racing concurrent decision commits and verification attempt leases',
              Match.value(maybePg).pipe(
                Match.when(Option.isNone, () =>
                  Effect.succeed({ skipped: true as const }),
                ),
                Match.when(Option.isSome, ({ value: { sql, store } }) =>
                  Effect.gen(function* () {
                    const runNonce = yield* Clock.currentTimeMillis
                    const orgId = OrganizationId.make(`org_pg_race_${runNonce}`)
                    const installationId = InstallationId.make('inst_pg_race_1')
                    const repoNodeId = RepositoryNodeId.make('R_kgDO_pg_race')
                    const prNumber = PullRequestNumber.make(77)
                    const crKey = makeChangeRequestKey({
                      organizationId: orgId,
                      installationId,
                      repositoryNodeId: repoNodeId,
                      pullRequestNumber: prNumber,
                    })
                    const actorUserId = UserId.make('user_pg_race_maintainer')
                    const nowMs = runNonce

                    yield* withTenantTransaction({
                      sql,
                      organizationId: orgId,
                      effect: sql`
                        INSERT INTO organizations (organization_id, created_at_ms)
                        VALUES (${orgId}, ${nowMs})
                        ON CONFLICT (organization_id) DO NOTHING
                      `.pipe(
                        Effect.andThen(
                          sql`
                            INSERT INTO change_requests (
                              organization_id,
                              change_request_key,
                              installation_id,
                              repository_node_id,
                              pull_request_number,
                              decision_version,
                              attempt_generation,
                              updated_at_ms
                            )
                            VALUES (
                              ${orgId},
                              ${crKey},
                              ${installationId},
                              ${repoNodeId},
                              ${prNumber},
                              0,
                              0,
                              ${nowMs}
                            )
                            ON CONFLICT (organization_id, change_request_key) DO NOTHING
                          `,
                        ),
                      ),
                    })

                    const racers = [1, 2, 3, 4] as const
                    const commands = Arr.map(racers, (idx) =>
                      makePendingCommand({
                        organizationId: orgId,
                        commandId: CommandId.make(
                          `cmd_pg_race_${runNonce}_${idx}`,
                        ),
                        decisionId: DecisionId.make(
                          `dec_pg_race_${runNonce}_${idx}`,
                        ),
                        changeRequestKey: crKey,
                        actorUserId,
                        nowMs,
                      }),
                    )

                    yield* Effect.forEach(
                      commands,
                      (command) =>
                        store.recordPendingDecision({
                          organizationId: orgId,
                          command,
                        }),
                      { concurrency: 1 },
                    )

                    const commitExits = yield* Effect.forEach(
                      commands,
                      (command, idx) =>
                        Effect.exit(
                          store.commitAuthorizedDecision({
                            organizationId: orgId,
                            command,
                            confirmingActorUserId: actorUserId,
                            receiptSurface: 'web_inbox',
                            receiptId: AuthorizationReceiptId.make(
                              `rcpt_pg_race_${runNonce}_${idx + 1}`,
                            ),
                            verifiedPermission: 'maintain',
                            verifiedPermissionAtMs: nowMs,
                            livePermissionMaxAgeMs: LIVE_PERMISSION_MAX_AGE_MS,
                            committedAtMs: nowMs,
                          }),
                        ),
                      { concurrency: 'unbounded' },
                    )

                    const headSha = CommitSha.make(Str.repeat(40)('b'))
                    const tarballSha256 = Sha256Hex.make(Str.repeat(64)('c'))

                    const leaseExits = yield* Effect.forEach(
                      racers,
                      (idx) =>
                        Effect.exit(
                          store.claimActiveAttempt({
                            organizationId: orgId,
                            changeRequestKey: crKey,
                            commandId: CommandId.make(
                              `cmd_pg_race_${runNonce}_${idx}`,
                            ),
                            commandSurface: 'web_inbox',
                            attemptId: AttemptId.make(
                              `att_pg_race_${runNonce}_${idx}`,
                            ),
                            headSha,
                            tarballSha256,
                          }),
                        ),
                      { concurrency: 'unbounded' },
                    )

                    const commitWinners = Arr.filter(
                      commitExits,
                      Exit.isSuccess,
                    )
                    const commitStaleErrors = Arr.filter(
                      commitExits,
                      (exit) =>
                        extractErrorTag(exit) === 'StaleVersionConflictError',
                    )
                    const leaseWinners = Arr.filter(leaseExits, Exit.isSuccess)
                    const leaseActiveErrors = Arr.filter(
                      leaseExits,
                      (exit) =>
                        extractErrorTag(exit) === 'ActiveAttemptConflictError',
                    )

                    return {
                      skipped: false as const,
                      commitWinnerCount: Arr.length(commitWinners),
                      commitStaleErrorCount: Arr.length(commitStaleErrors),
                      leaseWinnerCount: Arr.length(leaseWinners),
                      leaseActiveErrorCount: Arr.length(leaseActiveErrors),
                    }
                  }),
                ),
                Match.exhaustive,
              ),
            )

            yield* then(
              'exactly one decision commit and one attempt lease win under real Postgres contention',
              Effect.sync(() => {
                if (outcome.skipped) {
                  expect(outcome.skipped).toBe(true)
                } else {
                  expect(outcome.commitWinnerCount).toBe(1)
                  expect(outcome.commitStaleErrorCount).toBe(3)
                  expect(outcome.leaseWinnerCount).toBe(1)
                  expect(outcome.leaseActiveErrorCount).toBe(3)
                }
              }),
            )
          }),
        ),
    )
  })
})
