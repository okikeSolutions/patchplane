import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { runEffectScenario } from '@patchplane/testing'
import {
  PHASE1_MIGRATION_PATH,
  TENANT_SCOPED_TABLES,
} from '../../packages/plugins/src/postgres/schema-manifest.ts'
import {
  CONTROL_PLANE_HYPERDRIVE_POLICY,
  INTERNAL_WORKER_SUBDOMAIN_POLICY,
  SANDBOXED_ARTIFACT_ORIGIN_POLICY,
} from '../../apps/infra/src/index.ts'
import {
  ArchitecturePlatformLayer,
  isProductionSourceFile,
  listWorkspaceSourceFiles,
  parseSourceAst,
  readRepoFile,
} from './architecture-files.ts'

const FORBIDDEN_GLOBAL_IMPORT_PREFIXES: ReadonlyArray<string> = [
  'react',
  'react-dom',
  'foldkit',
  'convex',
  '@mariozechner/pi',
  '@alchemy.run/ai',
  '@alchemy.run/effect-cluster/Cloudflare/PoolWorker',
]

const FORBIDDEN_CORE_IMPORT_PREFIXES: ReadonlyArray<string> = [
  'alchemy',
  '@alchemy.run/',
  '@cloudflare/',
  '@effect/platform-cloudflare',
  '@effect/sql-pg',
  '@distilled.cloud/',
  '@workos-inc/',
  '@octokit/',
  'pg',
]

const EffectBoundaryRegistrySchema = Schema.Struct({
  version: Schema.Literal(2),
  exceptions: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      file: Schema.NonEmptyString,
      symbol: Schema.NonEmptyString,
      kind: Schema.Literals([
        'runtime-entry',
        'try-promise',
        'async-boundary',
        'native-promise',
      ]),
      expectedCount: Schema.Finite.pipe(
        Schema.check(Schema.isInt(), Schema.isGreaterThan(0)),
      ),
    }),
  ),
})
const decodeBoundaryRegistry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EffectBoundaryRegistrySchema),
)

const extractImports = (
  file: string,
  source: string,
): ReadonlyArray<string> => {
  const parsed = parseSourceAst({ file, source })
  const specifiers: Array<string> = []
  for (const stmt of parsed.program.body) {
    if (
      (stmt.type === 'ImportDeclaration' ||
        stmt.type === 'ExportAllDeclaration' ||
        stmt.type === 'ExportNamedDeclaration') &&
      stmt.source !== null &&
      stmt.source !== undefined &&
      typeof stmt.source.value === 'string'
    ) {
      specifiers.push(stmt.source.value)
    }
  }
  return specifiers
}

describe('Phase 0 Mechanical Architecture & Security Scenarios', () => {
  layer(ArchitecturePlatformLayer)((it) => {
    it.effect(
      'Given all workspace TypeScript source files, When AST import declarations are scanned, Then zero files import banned legacy or unsafe packages (React, Foldkit, Convex, Pi, @alchemy.run/ai, PoolWorker)',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const files = yield* given(
              'the complete list of workspace source files under packages/ and apps/',
              listWorkspaceSourceFiles,
            )

            const violations = yield* when(
              'every file is parsed with oxc-parser and checked against forbidden global import prefixes',
              Effect.gen(function* () {
                const found: Array<string> = []
                for (const file of files) {
                  const source = yield* readRepoFile(file)
                  for (const spec of extractImports(file, source)) {
                    for (const banned of FORBIDDEN_GLOBAL_IMPORT_PREFIXES) {
                      if (
                        spec === banned ||
                        Str.startsWith(`${banned}/`)(spec)
                      ) {
                        found.push(`${file} -> ${spec}`)
                      }
                    }
                  }
                }
                return found
              }),
            )

            yield* then(
              'workspace contains source files and zero banned imports exist',
              Effect.sync(() => {
                expect(files.length).toBeGreaterThan(0)
                expect(violations).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given vendor-agnostic core packages (domain, contracts, observability, core, testing), When their AST imports are inspected, Then zero cloud, provider, or upward workspace dependencies exist',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const coreFiles = yield* given(
              'all source files in vendor-agnostic packages',
              listWorkspaceSourceFiles.pipe(
                Effect.map((allFiles) =>
                  Arr.filter(
                    allFiles,
                    (file) =>
                      Str.startsWith('packages/domain/')(file) ||
                      Str.startsWith('packages/contracts/')(file) ||
                      Str.startsWith('packages/observability/')(file) ||
                      Str.startsWith('packages/core/')(file) ||
                      Str.startsWith('packages/testing/')(file),
                  ),
                ),
              ),
            )

            const violations = yield* when(
              'every import specifier is verified against vendor SDK and upward-dependency bans',
              Effect.gen(function* () {
                const found: Array<string> = []
                for (const file of coreFiles) {
                  const source = yield* readRepoFile(file)
                  for (const spec of extractImports(file, source)) {
                    for (const banned of FORBIDDEN_CORE_IMPORT_PREFIXES) {
                      if (spec === banned || Str.startsWith(banned)(spec)) {
                        found.push(`vendor:${file}->${spec}`)
                      }
                    }
                    if (
                      Str.startsWith('@patchplane/plugins')(spec) ||
                      Str.startsWith('@patchplane/infra')(spec) ||
                      Str.startsWith('@patchplane/worker')(spec) ||
                      Str.startsWith('@patchplane/web')(spec)
                    ) {
                      found.push(`upward:${file}->${spec}`)
                    }
                  }
                }
                return found
              }),
            )

            yield* then(
              'core packages exist and contain zero vendor or upward dependencies',
              Effect.sync(() => {
                expect(coreFiles.length).toBeGreaterThan(0)
                expect(violations).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given all production effect/ui files under apps/web/src, When checked for untrusted style and attrs sinks (S-09), Then zero raw .style(), .attrs(), or style attribute calls exist',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const webFiles = yield* given(
              'all production source files under apps/web/src/',
              listWorkspaceSourceFiles.pipe(
                Effect.map((allFiles) =>
                  Arr.filter(
                    allFiles,
                    (file) =>
                      Str.startsWith('apps/web/src/')(file) &&
                      isProductionSourceFile(file),
                  ),
                ),
              ),
            )

            const sinkViolations = yield* when(
              'production web views are scanned for unsafe .style(), .attrs(), and style attribute sinks',
              Effect.gen(function* () {
                const found: Array<string> = []
                for (const file of webFiles) {
                  const source = yield* readRepoFile(file)
                  if (/\.style\s*\(/.test(source)) {
                    found.push(`${file}:.style()`)
                  }
                  if (/\.attrs\s*\(/.test(source)) {
                    found.push(`${file}:.attrs()`)
                  }
                  if (/\.attr\s*\(\s*['"]style['"]/.test(source)) {
                    found.push(`${file}:.attr('style')`)
                  }
                }
                return found
              }),
            )

            yield* then(
              'at least one production web file is checked and zero unsafe sinks exist',
              Effect.sync(() => {
                expect(webFiles.length).toBeGreaterThan(0)
                expect(sinkViolations).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given the Phase-0 infra security policies and Effect boundary registry, When decoded and evaluated against S-01, S-09, and S-13 invariants, Then Hyperdrive no-cache/TLS/RLS, disabled workers.dev, separate eTLD+1 artifact origin, and zero Promise exceptions hold',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const inputs = yield* given(
              'infra security policy constants and config/effect-boundaries.json',
              readRepoFile('config/effect-boundaries.json').pipe(
                Effect.map((rawRegistry) => ({
                  rawRegistry,
                  hyperdrive: CONTROL_PLANE_HYPERDRIVE_POLICY,
                  internalWorker: INTERNAL_WORKER_SUBDOMAIN_POLICY,
                  artifactOrigin: SANDBOXED_ARTIFACT_ORIGIN_POLICY,
                })),
              ),
            )

            const decodedRegistry = yield* when(
              'the Effect boundary registry JSON is decoded through its strict Schema',
              decodeBoundaryRegistry(inputs.rawRegistry),
            )

            yield* then(
              'every normative infra default and zero-exception boundary contract holds',
              Effect.sync(() => {
                expect(inputs.hyperdrive.caching.disabled).toBe(true)
                expect(inputs.hyperdrive.sslmode).toBe('verify-full')
                expect(inputs.hyperdrive.useLeastPrivilegeAppRole).toBe(true)
                expect(inputs.hyperdrive.forceRowLevelSecurity).toBe(true)
                expect(inputs.hyperdrive.transactionScopedSetLocalOnly).toBe(
                  true,
                )
                expect(inputs.internalWorker.enabled).toBe(false)
                expect(inputs.internalWorker.previewsEnabled).toBe(false)
                expect(inputs.artifactOrigin.separateRegistrableDomain).toBe(
                  true,
                )
                expect(inputs.artifactOrigin.contentDisposition).toBe(
                  'attachment',
                )
                expect(inputs.artifactOrigin.xContentTypeOptions).toBe(
                  'nosniff',
                )
                expect(inputs.artifactOrigin.contentSecurityPolicy).toBe(
                  "sandbox; default-src 'none'",
                )
                expect(decodedRegistry.version).toBe(2)
                expect(decodedRegistry.exceptions).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given the Phase-1 PostgreSQL migration and RLS transaction helper, When checked for tenant isolation and active-attempt locking invariants, Then every tenant table has ENABLE+FORCE RLS with transaction-scoped set_config and partial unique active-attempt locking',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const files = yield* given(
              'the Phase-1 PostgreSQL migration SQL and RLS helper source',
              Effect.all(
                {
                  migrationSql: readRepoFile(PHASE1_MIGRATION_PATH),
                  rlsHelper: readRepoFile(
                    'packages/plugins/src/postgres/rls.ts',
                  ),
                },
                { concurrency: 2 },
              ),
            )

            const missingControls = yield* when(
              'every tenant-scoped table is checked for ENABLE+FORCE RLS and policies, and the RLS helper is checked for transaction-scoped set_config',
              Effect.sync(() => {
                const missing: Array<string> = []
                for (const table of TENANT_SCOPED_TABLES) {
                  if (
                    !Str.includes(
                      `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`,
                    )(files.migrationSql)
                  ) {
                    missing.push(`enable_rls:${table}`)
                  }
                  if (
                    !Str.includes(
                      `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`,
                    )(files.migrationSql)
                  ) {
                    missing.push(`force_rls:${table}`)
                  }
                  if (
                    !Str.includes(`ON ${table}`)(files.migrationSql) ||
                    !Str.includes(
                      "current_setting('app.current_org_id', true)",
                    )(files.migrationSql)
                  ) {
                    missing.push(`policy:${table}`)
                  }
                }
                if (
                  !Str.includes('verification_attempts_one_active_per_cr')(
                    files.migrationSql,
                  )
                ) {
                  missing.push('partial_unique_active_attempt_index')
                }
                if (
                  !Str.includes(
                    "set_config('app.current_org_id', ${input.organizationId}, true)",
                  )(files.rlsHelper)
                ) {
                  missing.push('transaction_scoped_set_config')
                }
                if (/\bSET\s+app\.current_org_id\b/i.test(files.rlsHelper)) {
                  missing.push('forbidden_session_level_set')
                }
                return missing
              }),
            )

            yield* then(
              'zero RLS or fencing controls are missing',
              Effect.sync(() => {
                expect(TENANT_SCOPED_TABLES.length).toBeGreaterThan(0)
                expect(missingControls).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given the Phase-1 cluster RPC contracts and package structure, When inspected for S-06 reference-only payloads and barrel removal, Then no raw untrusted text/credentials appear in RPC contracts and no multi-module barrel index.ts files exist',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const inputs = yield* given(
              'the cluster RPC contract source and workspace source file list',
              Effect.all(
                {
                  clusterContracts: readRepoFile(
                    'packages/contracts/src/cluster.ts',
                  ),
                  allFiles: listWorkspaceSourceFiles,
                },
                { concurrency: 2 },
              ),
            )

            const findings = yield* when(
              'cluster RPC contracts are checked against forbidden raw/credential field names and packages are checked for banned barrel files',
              Effect.sync(() => {
                const violations: Array<string> = []
                const bannedFields = [
                  'proposalText',
                  'commentBody',
                  'rawDiff',
                  'authorization:',
                  'cookie:',
                  'bearerToken',
                ]
                for (const field of bannedFields) {
                  if (Str.includes(field)(inputs.clusterContracts)) {
                    violations.push(`rpc_field:${field}`)
                  }
                }
                const bannedBarrels = [
                  'packages/domain/src/index.ts',
                  'packages/contracts/src/index.ts',
                  'packages/observability/src/index.ts',
                  'packages/core/src/index.ts',
                  'packages/plugins/src/index.ts',
                ]
                for (const barrel of bannedBarrels) {
                  if (Arr.contains(inputs.allFiles, barrel)) {
                    violations.push(`barrel:${barrel}`)
                  }
                }
                return violations
              }),
            )

            yield* then(
              'zero reference-only or barrel violations exist',
              Effect.sync(() => {
                expect(findings).toEqual([])
              }),
            )
          }),
        ),
    )
  })
})
