import * as Effect from 'effect/Effect'
import type { SqlClient, SqlError } from 'effect/sql'
import type { OrganizationId } from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'

/**
 * Executes an Effect inside a PostgreSQL transaction with transaction-scoped
 * Row Level Security (`set_config('app.current_org_id', orgId, true)` === `SET LOCAL`).
 *
 * Never uses session-level `SET`, which leaks tenant context across Hyperdrive
 * transaction-pooled connections (ADR 0011 / S-13).
 *
 * @stability unstable
 */
export const withTenantTransaction = <A, E, R>(input: {
  readonly sql: SqlClient.SqlClient
  readonly organizationId: OrganizationId
  readonly effect: Effect.Effect<A, E, R>
}): Effect.Effect<A, E | SqlError.SqlError, R> =>
  input.sql
    .withTransaction(
      input.sql`SELECT set_config('app.current_org_id', ${input.organizationId}, true)`.pipe(
        Effect.andThen(input.effect),
      ),
    )
    .pipe(
      withObservedSpan('Postgres.withTenantTransaction', {
        organizationId: input.organizationId,
      }),
    )
