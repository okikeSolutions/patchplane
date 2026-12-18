import * as PgClient from '@effect/sql-pg/PgClient'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import type { SqlClient, SqlError } from 'effect/sql'
import * as Str from 'effect/String'

export class PostgresTlsPolicyError extends Schema.TaggedError<
  PostgresTlsPolicyError,
  { readonly brand: unique symbol }
>()('PostgresTlsPolicyError', {
  reason: Schema.Literals([
    'invalid_database_url',
    'ssl_disabled_for_non_loopback_host',
    'weak_sslmode_for_non_loopback_host',
  ]),
}) {}

export interface PatchplanePostgresConfig {
  readonly url: Redacted.Redacted
  /**
   * TLS enforcement defaults to strict certificate + hostname verification
   * (`rejectUnauthorized: true`, per ADR 0011 / S-13 `verify-full`). Setting
   * `ssl: false` is permitted ONLY for local loopback test databases.
   */
  readonly ssl?: boolean
  /** Optional pinned CA certificate PEM string for TLS. */
  readonly ca?: string
  readonly maxConnections?: number
  readonly applicationName?: string
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
])

const WEAK_SSL_MODES: ReadonlySet<string> = new Set([
  'disable',
  'allow',
  'prefer',
  'require',
])

const isLoopbackHost = (hostname: string): boolean =>
  LOOPBACK_HOSTS.has(Str.toLowerCase(hostname))

const buildSslOption = (
  config: PatchplanePostgresConfig,
): boolean | { readonly rejectUnauthorized: true; readonly ca?: string } => {
  if (config.ssl === false) {
    return false
  }
  return Match.value(config.ca).pipe(
    Match.when(undefined, () => ({ rejectUnauthorized: true as const })),
    Match.orElse((ca) => ({ rejectUnauthorized: true as const, ca })),
  )
}

/**
 * Creates a pooled `@effect/sql-pg` client layer providing both `PgClient` and
 * Effect's vendor-agnostic `SqlClient` for Patchplane's Phase-1 authority
 * tables. Enforces strict TLS (`rejectUnauthorized: true`, optional pinned `ca`)
 * and rejects `ssl: false` or downgraded `sslmode` query parameters on any
 * non-loopback host.
 *
 * @stability unstable
 */
export const makePostgresSqlClientLayer = (
  config: PatchplanePostgresConfig,
): Layer.Layer<
  PgClient.PgClient | SqlClient.SqlClient,
  SqlError.SqlError | PostgresTlsPolicyError
> =>
  Layer.unwrap(
    Effect.try({
      try: () => new URL(Redacted.value(config.url)),
      catch: () =>
        PostgresTlsPolicyError.make({ reason: 'invalid_database_url' }),
    }).pipe(
      Effect.flatMap((parsed) => {
        const loopback = isLoopbackHost(parsed.hostname)
        if (config.ssl === false && !loopback) {
          return PostgresTlsPolicyError.make({
            reason: 'ssl_disabled_for_non_loopback_host',
          })
        }
        const sslmode = Str.toLowerCase(
          parsed.searchParams.get('sslmode') ?? '',
        )
        if (!loopback && sslmode !== '' && WEAK_SSL_MODES.has(sslmode)) {
          return PostgresTlsPolicyError.make({
            reason: 'weak_sslmode_for_non_loopback_host',
          })
        }
        return Effect.succeed(
          PgClient.layer({
            url: config.url,
            ssl: buildSslOption(config),
            maxConnections: config.maxConnections ?? 10,
            applicationName:
              config.applicationName ?? 'patchplane-control-plane',
          }),
        )
      }),
    ),
  )

const PgMaxConnectionsSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
  ),
)

/**
 * Loads `PatchplanePostgresConfig` from the active `effect/ConfigProvider`
 * (`DATABASE_URL` redacted + optional TLS/pool settings) and enforces strict
 * TLS policy (`verify-full` / `rejectUnauthorized: true`) via
 * `makePostgresSqlClientLayer`.
 *
 * @stability unstable
 */
export const PostgresSqlClientFromConfig: Layer.Layer<
  PgClient.PgClient | SqlClient.SqlClient,
  Config.ConfigError | SqlError.SqlError | PostgresTlsPolicyError
> = Layer.unwrap(
  Config.all({
    url: Config.Redacted('DATABASE_URL'),
    ssl: Config.option(Config.Boolean('PATCHPLANE_PG_SSL')),
    ca: Config.option(Config.NonEmptyString('PATCHPLANE_PG_CA_PEM')),
    maxConnections: Config.option(
      Config.schema(PgMaxConnectionsSchema, 'PATCHPLANE_PG_MAX_CONNECTIONS'),
    ),
    applicationName: Config.NonEmptyString(
      'PATCHPLANE_PG_APPLICATION_NAME',
    ).pipe(Config.withDefault('patchplane-control-plane')),
  }).pipe(
    Effect.map((raw) => {
      const optionalSsl = Option.match(raw.ssl, {
        onNone: () => ({}),
        onSome: (ssl) => ({ ssl }),
      })
      const optionalCa = Option.match(raw.ca, {
        onNone: () => ({}),
        onSome: (ca) => ({ ca }),
      })
      const optionalMaxConnections = Option.match(raw.maxConnections, {
        onNone: () => ({}),
        onSome: (maxConnections) => ({ maxConnections }),
      })
      return makePostgresSqlClientLayer({
        url: raw.url,
        ...optionalSsl,
        ...optionalCa,
        ...optionalMaxConnections,
        applicationName: raw.applicationName,
      })
    }),
  ),
)
