import * as Neon from '@alchemy.run/neon'
import * as Alchemy from 'alchemy'
import * as Effect from 'effect/Effect'

/**
 * Patchplane V2 Phase-1 PostgreSQL 17 infrastructure stack powered by
 * `@alchemy.run/neon`.
 *
 * Provisions a Neon PostgreSQL 17 project and applies the Phase-1 authority &
 * `FORCE ROW LEVEL SECURITY` migration (`0001_phase1_authority_and_rls.sql`).
 * Used for ephemeral live integration test stages (`--stage test-pg17`) and
 * foundation dev planning (`bun run infra:plan`).
 */
export default Alchemy.Stack(
  'PatchplanePhase1',
  {
    providers: Neon.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const database = yield* Neon.Project('authority-db', {
      region: 'aws-eu-central-1',
      pgVersion: 17,
      migrations: '../../packages/plugins/src/postgres/migrations',
    })

    return {
      projectId: database.projectId,
      defaultBranchId: database.defaultBranchId,
      databaseName: database.databaseName,
      host: database.origin.host,
    }
  }),
)
