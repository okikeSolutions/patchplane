import { BunRuntime, BunServices } from '@effect/platform-bun'
import * as Arr from 'effect/Array'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { SqlClient } from 'effect/sql'
import * as Str from 'effect/String'
import { makePostgresSqlClientLayer } from '../packages/plugins/src/postgres/pg-client.ts'

const REPO_ROOT_URL = new URL('..', import.meta.url)
const STAGE = 'test-pg17'

class NeonIntegrationRunnerError extends Schema.TaggedError<
  NeonIntegrationRunnerError,
  { readonly brand: unique symbol }
>()('NeonIntegrationRunnerError', {
  step: Schema.String,
  exitCode: Schema.optional(Schema.Int),
}) {}

const AlchemyNeonStateSchema = Schema.Struct({
  attr: Schema.Struct({
    connectionUri: Schema.NonEmptyString,
    origin: Schema.Struct({
      host: Schema.NonEmptyString,
      port: Schema.Int,
      database: Schema.NonEmptyString,
    }),
  }),
})

const decodeNeonState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AlchemyNeonStateSchema),
)

const runSubprocess = (input: {
  readonly step: string
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string | Redacted.Redacted | undefined>
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const baseOptions = {
      cwd: input.cwd,
      stdout: 'inherit' as const,
      stderr: 'inherit' as const,
      extendEnv: true,
    }
    const cmdOptions = Match.value(input.env).pipe(
      Match.when(undefined, () => baseOptions),
      Match.orElse((env) => ({ ...baseOptions, env })),
    )
    const cmd = ChildProcess.make(input.command, input.args, cmdOptions)
    const exitCode = yield* Effect.scoped(
      spawner.spawn(cmd).pipe(Effect.flatMap((handle) => handle.exitCode)),
    )
    if (Number(exitCode) !== 0) {
      return yield* NeonIntegrationRunnerError.make({
        step: input.step,
        exitCode: Number(exitCode),
      })
    }
    return undefined
  })

const provisionLeastPrivilegeAppRole = (input: {
  readonly adminUrl: Redacted.Redacted
  readonly appPassword: Redacted.Redacted
}) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      makePostgresSqlClientLayer({
        url: input.adminUrl,
        ssl: true,
        maxConnections: 2,
        applicationName: 'patchplane-neon-role-bootstrap',
      }),
    )
    const sql = Context.get(services, SqlClient.SqlClient)
    const passwordHex = Redacted.value(input.appPassword)
    // Neon API roles inherit neon_superuser (BYPASSRLS), whereas a plain SQL
    // `CREATE ROLE ... LOGIN` executed by neondb_owner automatically receives
    // `rolsuper = false` and `rolbypassrls = false` (Neon forbids specifying
    // superuser-only clauses like NOSUPERUSER/NOBYPASSRLS explicitly).
    yield* sql.unsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patchplane_app') THEN
          CREATE ROLE patchplane_app LOGIN;
        END IF;
      END
      $$
    `)
    yield* sql.unsafe(
      `ALTER ROLE patchplane_app WITH LOGIN PASSWORD '${passwordHex}'`,
    )
    yield* sql.unsafe('GRANT USAGE ON SCHEMA public TO patchplane_app')
    yield* sql.unsafe(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO patchplane_app',
    )
    yield* sql.unsafe(
      'REVOKE UPDATE, DELETE ON authorization_receipts, derived_check_sets, derived_check_challenges, patch_reports FROM patchplane_app',
    )
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const random = yield* SecureRandom.SecureRandom

  const rootUrlPath = yield* path.fromFileUrl(REPO_ROOT_URL)
  const rootDir = path.resolve(rootUrlPath)
  const envLocalPath = path.join(rootDir, '.env.local')
  const hasEnvLocal = yield* fs.exists(envLocalPath)
  const envFileArgs: ReadonlyArray<string> = Match.value(hasEnvLocal).pipe(
    Match.when(true, () => ['--env-file', '../../.env.local']),
    Match.when(false, () => []),
    Match.exhaustive,
  )

  const destroyStage = runSubprocess({
    step: 'alchemy-destroy',
    command: 'bun',
    args: [
      '--cwd',
      'apps/infra',
      'alchemy',
      'destroy',
      '--stage',
      STAGE,
      ...envFileArgs,
      '--yes',
      '--no-input',
    ],
    cwd: rootDir,
  }).pipe(
    Effect.tap(() =>
      Console.log(`[neon-pg17] Destroyed ephemeral stage ${STAGE}`),
    ),
    Effect.ignore,
  )

  yield* Effect.gen(function* () {
    yield* Console.log(
      `[neon-pg17] Deploying ephemeral Neon PG17 stage ${STAGE}...`,
    )
    yield* runSubprocess({
      step: 'alchemy-deploy',
      command: 'bun',
      args: [
        '--cwd',
        'apps/infra',
        'alchemy',
        'deploy',
        '--stage',
        STAGE,
        ...envFileArgs,
        '--yes',
        '--no-input',
        '--adopt',
      ],
      cwd: rootDir,
    })

    const statePath = path.join(
      rootDir,
      'apps/infra/.alchemy/state/PatchplaneControlPlane',
      STAGE,
      'authority-db.json',
    )
    const rawState = yield* fs.readFileString(statePath)
    const state = yield* decodeNeonState(rawState)
    const { host, port, database } = state.attr.origin
    const parsedOwnerUrl = new URL(state.attr.connectionUri)
    parsedOwnerUrl.searchParams.set('sslmode', 'verify-full')
    const adminUrl = Redacted.make(parsedOwnerUrl.toString())
    const passwordBytes = yield* random.randomBytes(24)
    const appPasswordHex = Arr.join(
      Arr.map(Array.from(passwordBytes), (b) =>
        Str.padStart(2, '0')(b.toString(16)),
      ),
      '',
    )
    const appPassword = Redacted.make(appPasswordHex)

    yield* Console.log(
      `[neon-pg17] Provisioning least-privilege NOSUPERUSER NOBYPASSRLS role patchplane_app on ${host}...`,
    )
    yield* provisionLeastPrivilegeAppRole({ adminUrl, appPassword })

    const appUrl = Redacted.make(
      `postgres://patchplane_app:${appPasswordHex}@${host}:${port}/${database}?sslmode=verify-full`,
    )

    yield* Console.log(
      '[neon-pg17] Running Phase 1 & Phase 2A integration suites against live Neon PG17...',
    )
    yield* runSubprocess({
      step: 'vitest-integration',
      command: 'bun',
      args: ['run', 'test:integration'],
      cwd: rootDir,
      env: {
        PATCHPLANE_TEST_DATABASE_URL: appUrl,
        PATCHPLANE_TEST_DATABASE_SSL: 'true',
      },
    })
  }).pipe(Effect.ensuring(destroyStage))
})

const MainLayer = Layer.mergeAll(BunServices.layer, SecureRandom.layerWebCrypto)

BunRuntime.runMain(program.pipe(Effect.provide(MainLayer)))
