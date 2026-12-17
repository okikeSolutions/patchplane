import * as PgClient from '@effect/sql-pg/PgClient'
import type * as Layer from 'effect/Layer'
import type * as Redacted from 'effect/Redacted'
import type { SqlClient, SqlError } from 'effect/sql'

export interface PatchplanePostgresConfig {
  readonly url: Redacted.Redacted
  /**
   * TLS enforcement defaults to `true` (`verify-full` certificate validation
   * per ADR 0011 / S-13). Set to `false` only for ephemeral local loopback
   * test databases.
   */
  readonly ssl?: boolean
  readonly maxConnections?: number
  readonly applicationName?: string
}

/**
 * Creates a pooled `@effect/sql-pg` client layer providing both `PgClient` and
 * Effect's vendor-agnostic `SqlClient` for Patchplane's Phase-1 authority
 * tables. Uses `ssl: true` by default so production and Hyperdrive origins
 * never silently downgrade to unencrypted connections.
 *
 * @stability unstable
 */
export const makePostgresSqlClientLayer = (
  config: PatchplanePostgresConfig,
): Layer.Layer<PgClient.PgClient | SqlClient.SqlClient, SqlError.SqlError> =>
  PgClient.layer({
    url: config.url,
    ssl: config.ssl ?? true,
    maxConnections: config.maxConnections ?? 10,
    applicationName: config.applicationName ?? 'patchplane-control-plane',
  })
