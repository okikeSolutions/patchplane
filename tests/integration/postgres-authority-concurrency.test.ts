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
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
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

/**
 * Application connection URL using the least-privilege non-owner role
 * (`patchplane_app`, `NOSUPERUSER NOBYPASSRLS`) required to exercise
 * `FORCE ROW LEVEL SECURITY` and `authorization_receipts` immutability.
 */
const TestDatabaseUrlConfig = Config.option(
  Config.Redacted('PATCHPLANE_TEST_DATABASE_URL'),
)

/**
 * Optional DDL/admin connection URL used solely to apply
 * `0001_phase1_authority_and_rls.sql` when the database is empty.
 */
const TestAdminDatabaseUrlConfig = Config.option(
  Config.Redacted('PATCHPLANE_TEST_ADMIN_DATABASE_URL'),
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
    const maybeAdminUrl = yield* TestAdminDatabaseUrlConfig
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
          const adminUrl = Option.getOrElse(maybeAdminUrl, () => url)
          const adminServices = yield* Layer.build(
            makePostgresSqlClientLayer({
              url: adminUrl,
              ssl,
              maxConnections: 2,
              applicationName: 'patchplane-pg-integration-migrate',
            }),
          )
          const adminSql = Context.get(adminServices, SqlClient.SqlClient)
          const checkSchema = SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({ exists: Schema.Boolean }),
            execute: () =>
              adminSql`SELECT to_regclass('public.organizations') IS NOT NULL AS exists`,
          })
          const schemaCheck = yield* checkSchema(undefined)
          if (!schemaCheck.exists) {
            yield* adminSql.unsafe(ddl)
          }

          const appPgLayer = Layer.provideMerge(
            AuthorityStorePgLive,
            makePostgresSqlClientLayer({
              url,
              ssl,
              maxConnections: 8,
              applicationName: 'patchplane-pg-integration-test',
            }),
          )
          const services = yield* Layer.build(appPgLayer)
          const sql = Context.get(services, SqlClient.SqlClient)
          const store = Context.get(services, AuthorityStore)
          return Option.some<TestPostgresHandles>({ sql, store })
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

const OrgIdRowSchema = Schema.Struct({
  organization_id: Schema.String,
})

const ChangeRequestRowSchema = Schema.Struct({
  change_request_key: Schema.String,
})

const RoleFlagsSchema = Schema.Struct({
  rolsuper: Schema.Boolean,
  rolbypassrls: Schema.Boolean,
})

const makeQueuedCommand = (input: {
  readonly organizationId: OrganizationId
  readonly commandId: CommandId
  readonly decisionId: DecisionId
  readonly changeRequestKey: ReturnType<typeof makeChangeRequestKey>
  readonly actionKind: 'requirement_approval' | 'start_verification_attempt'
  readonly actorUserId: UserId
  readonly nowMs: number
}): StoredCommandRecord => ({
  organizationId: input.organizationId,
  commandId: input.commandId,
  decisionId: input.decisionId,
  changeRequestKey: input.changeRequestKey,
  actionKind: input.actionKind,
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

const insertQueuedCommand = (input: {
  readonly sql: SqlClient.SqlClient
  readonly command: StoredCommandRecord
}) =>
  withTenantTransaction({
    sql: input.sql,
    organizationId: input.command.organizationId,
    effect: input.sql`
      INSERT INTO change_request_commands (
        organization_id,
        command_id,
        decision_id,
        change_request_key,
        action_kind,
        actor_user_id,
        actor_surface,
        expected_decision_version,
        proposal_version_digest,
        permission_level,
        permission_verified_at_ms,
        status,
        created_at_ms
      )
      VALUES (
        ${input.command.organizationId},
        ${input.command.commandId},
        ${input.command.decisionId},
        ${input.command.changeRequestKey},
        ${input.command.actionKind},
        ${input.command.actor.userId},
        ${input.command.actor.surface},
        ${input.command.expectedDecisionVersion},
        ${input.command.proposalVersionDigest},
        ${input.command.permissionLevel},
        ${input.command.permissionVerifiedAtMs}::bigint,
        ${input.command.status},
        ${input.command.createdAtMs}::bigint
      )
    `.pipe(Effect.asVoid),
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

describe('PostgreSQL 17 TLS policy, FORCE RLS, and concurrency fencing (opt-in live PG via PATCHPLANE_TEST_DATABASE_URL)', () => {
  layer(OptionalTestPostgresLayer, { excludeTestServices: true })((it) => {
    it.effect(
      'Given non-loopback PostgreSQL URLs with ssl disabled or downgraded sslmode, When makePostgresSqlClientLayer validates TLS policy, Then it fails closed with PostgresTlsPolicyError',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const configs = yield* given(
              'non-loopback Postgres URLs attempting ssl: false or sslmode=disable/require',
              Effect.succeed({
                remoteSslDisabled: {
                  url: Redacted.make('postgres://user:pass@db.neon.tech/app'),
                  ssl: false,
                },
                remoteWeakSslMode: {
                  url: Redacted.make(
                    'postgres://user:pass@db.neon.tech/app?sslmode=require',
                  ),
                },
                invalidUrl: {
                  url: Redacted.make('not-a-valid-url'),
                },
              }),
            )

            const exits = yield* when(
              'building layers for each disallowed TLS configuration',
              Effect.all(
                {
                  disabledExit: makePostgresSqlClientLayer(
                    configs.remoteSslDisabled,
                  ).pipe(Layer.build, Effect.scoped, Effect.exit),
                  weakExit: makePostgresSqlClientLayer(
                    configs.remoteWeakSslMode,
                  ).pipe(Layer.build, Effect.scoped, Effect.exit),
                  invalidExit: makePostgresSqlClientLayer(
                    configs.invalidUrl,
                  ).pipe(Layer.build, Effect.scoped, Effect.exit),
                },
                { concurrency: 'unbounded' },
              ),
            )

            yield* then(
              'each non-compliant TLS config fails closed with PostgresTlsPolicyError',
              Effect.sync(() => {
                expect(extractErrorTag(exits.disabledExit)).toBe(
                  'PostgresTlsPolicyError',
                )
                expect(extractErrorTag(exits.weakExit)).toBe(
                  'PostgresTlsPolicyError',
                )
                expect(extractErrorTag(exits.invalidExit)).toBe(
                  'PostgresTlsPolicyError',
                )
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a real PostgreSQL 17 database running as a least-privilege non-owner role with FORCE ROW LEVEL SECURITY, When queries execute across org boundaries or without SET LOCAL app.current_org_id, Then cross-tenant rows across organizations and change_requests are invisible and authorization_receipts rejects mutation',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const maybePg = yield* given(
              'optional real PostgreSQL 17 test handles',
              OptionalTestPostgres,
            )

            const outcome = yield* when(
              'evaluating least-privilege role flags, cross-tenant RLS isolation, and receipt immutability against PostgreSQL 17',
              Match.value(maybePg).pipe(
                Match.when(Option.isNone, () =>
                  Effect.succeed({ skipped: true as const }),
                ),
                Match.when(Option.isSome, ({ value: { sql } }) =>
                  Effect.gen(function* () {
                    const random = yield* SecureRandom.SecureRandom
                    const runId = yield* random.uuidV7()
                    const nowMs = yield* Clock.currentTimeMillis
                    const orgA = OrganizationId.make(`org_pg_rls_a_${runId}`)
                    const orgB = OrganizationId.make(`org_pg_rls_b_${runId}`)
                    const crKeyB = makeChangeRequestKey({
                      organizationId: orgB,
                      installationId: InstallationId.make('inst_rls_b'),
                      repositoryNodeId: RepositoryNodeId.make('R_rls_b'),
                      pullRequestNumber: PullRequestNumber.make(1),
                    })

                    const getRoleFlags = SqlSchema.findOne({
                      Request: Schema.Void,
                      Result: RoleFlagsSchema,
                      execute: () =>
                        sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
                    })
                    const roleFlags = yield* getRoleFlags(undefined)

                    const findOrgById = SqlSchema.findAll({
                      Request: Schema.String,
                      Result: OrgIdRowSchema,
                      execute: (orgId) =>
                        sql`SELECT organization_id FROM organizations WHERE organization_id = ${orgId}`,
                    })
                    const findCrByKey = SqlSchema.findAll({
                      Request: Schema.String,
                      Result: ChangeRequestRowSchema,
                      execute: (key) =>
                        sql`SELECT change_request_key FROM change_requests WHERE change_request_key = ${key}`,
                    })

                    yield* withTenantTransaction({
                      sql,
                      organizationId: orgA,
                      effect: sql`
                        INSERT INTO organizations (organization_id, created_at_ms)
                        VALUES (${orgA}, ${nowMs}::bigint)
                      `,
                    })
                    yield* withTenantTransaction({
                      sql,
                      organizationId: orgB,
                      effect: sql`
                        INSERT INTO organizations (organization_id, created_at_ms)
                        VALUES (${orgB}, ${nowMs}::bigint)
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
                              ${orgB},
                              ${crKeyB},
                              'inst_rls_b',
                              'R_rls_b',
                              1,
                              0,
                              0,
                              ${nowMs}::bigint
                            )
                          `,
                        ),
                      ),
                    })

                    const crossTenantOrgRows = yield* withTenantTransaction({
                      sql,
                      organizationId: orgA,
                      effect: findOrgById(orgB),
                    })
                    const crossTenantCrRows = yield* withTenantTransaction({
                      sql,
                      organizationId: orgA,
                      effect: findCrByKey(crKeyB),
                    })
                    const unsetTenantOrgRows = yield* findOrgById(orgA)

                    const deleteReceiptExit = yield* Effect.exit(
                      withTenantTransaction({
                        sql,
                        organizationId: orgA,
                        effect: sql`DELETE FROM authorization_receipts WHERE organization_id = ${orgA}`,
                      }),
                    )

                    return {
                      skipped: false as const,
                      rolsuper: roleFlags.rolsuper,
                      rolbypassrls: roleFlags.rolbypassrls,
                      crossTenantOrgCount: Arr.length(crossTenantOrgRows),
                      crossTenantCrCount: Arr.length(crossTenantCrRows),
                      unsetTenantOrgCount: Arr.length(unsetTenantOrgRows),
                      deleteReceiptRejected: Exit.isFailure(deleteReceiptExit),
                    }
                  }),
                ),
                Match.exhaustive,
              ),
            )

            yield* then(
              'role has neither SUPERUSER nor BYPASSRLS, zero cross-tenant or unset-context rows leak, and receipt deletion is denied',
              Effect.sync(() => {
                if (outcome.skipped) {
                  expect(outcome.skipped).toBe(true)
                } else {
                  expect(outcome.rolsuper).toBe(false)
                  expect(outcome.rolbypassrls).toBe(false)
                  expect(outcome.crossTenantOrgCount).toBe(0)
                  expect(outcome.crossTenantCrCount).toBe(0)
                  expect(outcome.unsetTenantOrgCount).toBe(0)
                  expect(outcome.deleteReceiptRejected).toBe(true)
                }
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given four concurrent pending decision commits and four concurrent start_verification_attempt leases against real PostgreSQL 17, When raced on the same ChangeRequest, Then optimistic decision_version fencing and the active-attempt partial unique index each admit exactly one winner',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const maybePg = yield* given(
              'optional real PostgreSQL 17 test handles',
              OptionalTestPostgres,
            )

            const outcome = yield* when(
              'inserting queued decision and attempt commands and racing concurrent commits and leases',
              Match.value(maybePg).pipe(
                Match.when(Option.isNone, () =>
                  Effect.succeed({ skipped: true as const }),
                ),
                Match.when(Option.isSome, ({ value: { sql, store } }) =>
                  Effect.gen(function* () {
                    const random = yield* SecureRandom.SecureRandom
                    const runId = yield* random.uuidV7()
                    const nowMs = yield* Clock.currentTimeMillis
                    const orgId = OrganizationId.make(`org_pg_race_${runId}`)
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

                    yield* withTenantTransaction({
                      sql,
                      organizationId: orgId,
                      effect: sql`
                        INSERT INTO organizations (organization_id, created_at_ms)
                        VALUES (${orgId}, ${nowMs}::bigint)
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
                              ${nowMs}::bigint
                            )
                          `,
                        ),
                      ),
                    })

                    const racers = [1, 2, 3, 4] as const
                    const decisionCommands = Arr.map(racers, (idx) =>
                      makeQueuedCommand({
                        organizationId: orgId,
                        commandId: CommandId.make(`cmd_pg_dec_${runId}_${idx}`),
                        decisionId: DecisionId.make(
                          `dec_pg_race_${runId}_${idx}`,
                        ),
                        changeRequestKey: crKey,
                        actionKind: 'requirement_approval',
                        actorUserId,
                        nowMs,
                      }),
                    )
                    const attemptCommands = Arr.map(racers, (idx) =>
                      makeQueuedCommand({
                        organizationId: orgId,
                        commandId: CommandId.make(`cmd_pg_att_${runId}_${idx}`),
                        decisionId: DecisionId.make(
                          `dec_pg_att_${runId}_${idx}`,
                        ),
                        changeRequestKey: crKey,
                        actionKind: 'start_verification_attempt',
                        actorUserId,
                        nowMs,
                      }),
                    )

                    yield* Effect.forEach(
                      [...decisionCommands, ...attemptCommands],
                      (command) => insertQueuedCommand({ sql, command }),
                      { concurrency: 1 },
                    )

                    yield* Effect.forEach(
                      decisionCommands,
                      (command) =>
                        store.recordPendingDecision({
                          organizationId: orgId,
                          command,
                        }),
                      { concurrency: 1 },
                    )

                    const commitExits = yield* Effect.forEach(
                      decisionCommands,
                      (command, idx) =>
                        Effect.exit(
                          store.commitAuthorizedDecision({
                            organizationId: orgId,
                            command,
                            confirmingActorUserId: actorUserId,
                            receiptSurface: 'web_inbox',
                            receiptId: AuthorizationReceiptId.make(
                              `rcpt_pg_race_${runId}_${idx + 1}`,
                            ),
                            verifiedPermission: 'maintain',
                            verifiedPermissionAtMs: nowMs,
                            livePermissionMaxAgeMs: LIVE_PERMISSION_MAX_AGE_MS,
                            committedAtMs: nowMs,
                            requirePendingWebAuthn: true,
                          }),
                        ),
                      { concurrency: 'unbounded' },
                    )

                    const headSha = CommitSha.make(Str.repeat(40)('b'))
                    const tarballSha256 = Sha256Hex.make(Str.repeat(64)('c'))

                    const leaseExits = yield* Effect.forEach(
                      attemptCommands,
                      (command, idx) =>
                        Effect.exit(
                          store.claimActiveAttempt({
                            organizationId: orgId,
                            changeRequestKey: crKey,
                            commandId: command.commandId,
                            commandSurface: 'web_inbox',
                            attemptId: AttemptId.make(
                              `att_pg_race_${runId}_${idx + 1}`,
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
