import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Predicate from 'effect/Predicate'
import * as Rec from 'effect/Record'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { runEffectScenario } from '@patchplane/testing'
import {
  MIGRATION_PATHS,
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
  '@effect/platform-bun',
  '@effect/sql-pg',
  '@distilled.cloud/',
  '@simplewebauthn/',
  '@workos-inc/',
  '@octokit/',
  'pg',
]

const FORBIDDEN_WEB_IMPORT_PREFIXES: ReadonlyArray<string> = [
  '@patchplane/core',
  '@patchplane/plugins',
  '@patchplane/worker',
  '@patchplane/cli',
  '@patchplane/infra',
  '@effect/platform-bun',
  '@effect/sql-pg',
  'alchemy',
  '@alchemy.run/',
]

const FORBIDDEN_WEB_ATTR_NAMES: ReadonlySet<string> = new Set([
  'style',
  'srcdoc',
  'onclick',
  'onerror',
  'onload',
  'onmouseover',
  'onfocus',
])

const EffectBoundaryRegistrySchema = Schema.Struct({
  version: Schema.Literal(2),
  exceptions: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      file: Schema.NonEmptyString,
      symbol: Schema.NonEmptyString,
      kind: Schema.Literals([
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

const walkAstNodes = (
  node: unknown,
  visit: (record: Readonly<Record<string, unknown>>) => void,
  visited = new WeakSet<object>(),
): void => {
  if (!Predicate.isReadonlyObject(node) || visited.has(node)) {
    return
  }
  visited.add(node)
  visit(node)
  for (const [key, value] of Rec.toEntries(node)) {
    if (key === 'parent') continue
    Match.value(value).pipe(
      Match.when(
        (v: unknown): v is ReadonlyArray<unknown> => Arr.isArray(v),
        (items) => {
          for (const item of items) {
            walkAstNodes(item, visit, visited)
          }
        },
      ),
      Match.when(Predicate.isReadonlyObject, (child) => {
        walkAstNodes(child, visit, visited)
      }),
      Match.orElse(() => undefined),
    )
  }
}

const extractStaticStringLiteral = (node: unknown): string | undefined => {
  if (!Predicate.isReadonlyObject(node)) {
    return undefined
  }
  return Match.value(node.type).pipe(
    Match.when('Literal', () => {
      if (typeof node.value === 'string') {
        return node.value
      }
      return undefined
    }),
    Match.when('TemplateLiteral', () => {
      if (!Arr.isArray(node.quasis)) {
        return undefined
      }
      const parts: Array<string> = []
      for (const q of node.quasis) {
        if (
          Predicate.isReadonlyObject(q) &&
          Predicate.isReadonlyObject(q.value) &&
          typeof q.value.raw === 'string'
        ) {
          parts.push(q.value.raw)
        }
      }
      return Arr.join(parts, '')
    }),
    Match.orElse(() => undefined),
  )
}

const extractImports = (
  file: string,
  source: string,
): ReadonlyArray<string> => {
  const parsed = parseSourceAst({ file, source })
  const specifiers: Array<string> = []
  walkAstNodes(parsed.program, (node) => {
    const type = node.type
    const specifier = Match.value(type).pipe(
      Match.whenOr(
        'ImportDeclaration',
        'ExportAllDeclaration',
        'ExportNamedDeclaration',
        () => {
          if (
            Predicate.isReadonlyObject(node.source) &&
            typeof node.source.value === 'string'
          ) {
            return node.source.value
          }
          return undefined
        },
      ),
      Match.when('ImportExpression', () =>
        extractStaticStringLiteral(node.source),
      ),
      Match.orElse(() => undefined),
    )
    if (specifier !== undefined) {
      specifiers.push(specifier)
    }
  })
  return specifiers
}

const scanWebAstForUnsafeSinks = (
  file: string,
  source: string,
): ReadonlyArray<string> => {
  const parsed = parseSourceAst({ file, source })
  const violations: Array<string> = []
  walkAstNodes(parsed.program, (node) => {
    if (
      node.type !== 'CallExpression' ||
      !Predicate.isReadonlyObject(node.callee) ||
      node.callee.type !== 'MemberExpression'
    ) {
      return
    }
    const callee = node.callee
    const propName: string | undefined = Match.value(callee.computed).pipe(
      Match.when(false, () => {
        if (
          Predicate.isReadonlyObject(callee.property) &&
          callee.property.type === 'Identifier' &&
          typeof callee.property.name === 'string'
        ) {
          return callee.property.name
        }
        return undefined
      }),
      Match.when(true, () => extractStaticStringLiteral(callee.property)),
      Match.orElse(() => undefined),
    )
    if (propName === 'style' || propName === 'attrs') {
      violations.push(`${file}:.${propName}()`)
      return
    }
    if (propName === 'attr' && Arr.isArray(node.arguments)) {
      const attrName = extractStaticStringLiteral(node.arguments[0])
      if (attrName !== undefined) {
        const lower = Str.toLowerCase(Str.trim(attrName))
        if (
          FORBIDDEN_WEB_ATTR_NAMES.has(lower) ||
          Str.startsWith('on')(lower)
        ) {
          violations.push(`${file}:.attr('${lower}')`)
        }
      }
    }
  })
  return violations
}

const matchesPrefix = (spec: string, prefix: string): boolean =>
  spec === prefix ||
  Str.startsWith(`${prefix}/`)(spec) ||
  (Str.endsWith('/')(prefix) && Str.startsWith(prefix)(spec))

interface ParsedWorkspaceFile {
  readonly file: string
  readonly source: string
  readonly imports: ReadonlyArray<string>
}

class WorkspaceSnapshot extends Context.Service<
  WorkspaceSnapshot,
  ReadonlyArray<ParsedWorkspaceFile>
>()(
  'patchplane-monorepo/tests/architecture/architecture-boundaries.test/WorkspaceSnapshot',
) {}

const ArchitectureTestLayer = Layer.effect(
  WorkspaceSnapshot,
  listWorkspaceSourceFiles.pipe(
    Effect.flatMap((files) =>
      Effect.forEach(
        files,
        (file) =>
          readRepoFile(file).pipe(
            Effect.map((source) => ({
              file,
              source,
              imports: extractImports(file, source),
            })),
          ),
        { concurrency: 'unbounded' },
      ),
    ),
  ),
).pipe(Layer.provideMerge(ArchitecturePlatformLayer))

describe('Phase 0 Mechanical Architecture & Security Scenarios', () => {
  layer(ArchitectureTestLayer)((it) => {
    it.effect(
      'Given all workspace TypeScript source files, When AST static and dynamic imports are scanned, Then zero files import banned legacy or unsafe packages (React, Foldkit, Convex, Pi, @alchemy.run/ai, PoolWorker)',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const files = yield* given(
              'the parsed snapshot of workspace source files under packages/ and apps/',
              WorkspaceSnapshot,
            )

            const violations = yield* when(
              'every file is checked against forbidden global import prefixes',
              Effect.sync(() => {
                const found: Array<string> = []
                for (const { file, imports } of files) {
                  for (const spec of imports) {
                    for (const banned of FORBIDDEN_GLOBAL_IMPORT_PREFIXES) {
                      if (matchesPrefix(spec, banned)) {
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
      'Given vendor-agnostic packages and apps/web, When their AST imports are inspected for layer direction and vendor isolation, Then zero vendor SDKs, cross-package relative escapes, or upward workspace dependencies exist',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const allFiles = yield* given(
              'all parsed workspace source files under packages/ and apps/',
              WorkspaceSnapshot,
            )

            const violations = yield* when(
              'every file import is checked against core vendor isolation, intra-layer dependency direction, and apps/web isolation',
              Effect.sync(() => {
                const found: Array<string> = []
                for (const { file, imports } of allFiles) {
                  const isCoreLayer =
                    Str.startsWith('packages/domain/')(file) ||
                    Str.startsWith('packages/contracts/')(file) ||
                    Str.startsWith('packages/observability/')(file) ||
                    Str.startsWith('packages/core/')(file) ||
                    Str.startsWith('packages/testing/')(file)

                  if (isCoreLayer) {
                    for (const spec of imports) {
                      for (const banned of FORBIDDEN_CORE_IMPORT_PREFIXES) {
                        if (matchesPrefix(spec, banned)) {
                          found.push(`vendor:${file}->${spec}`)
                        }
                      }
                      if (
                        matchesPrefix(spec, '@patchplane/plugins') ||
                        matchesPrefix(spec, '@patchplane/cli') ||
                        matchesPrefix(spec, '@patchplane/infra') ||
                        matchesPrefix(spec, '@patchplane/worker') ||
                        matchesPrefix(spec, '@patchplane/web') ||
                        Str.includes('/plugins/')(spec) ||
                        Str.includes('/apps/')(spec)
                      ) {
                        found.push(`upward:${file}->${spec}`)
                      }
                    }
                  }

                  if (Str.startsWith('packages/domain/')(file)) {
                    for (const spec of imports) {
                      if (
                        matchesPrefix(spec, '@patchplane/contracts') ||
                        matchesPrefix(spec, '@patchplane/observability') ||
                        matchesPrefix(spec, '@patchplane/core') ||
                        matchesPrefix(spec, '@patchplane/testing')
                      ) {
                        found.push(`domain_upward:${file}->${spec}`)
                      }
                    }
                  }

                  if (
                    Str.startsWith('packages/contracts/')(file) ||
                    Str.startsWith('packages/observability/')(file)
                  ) {
                    for (const spec of imports) {
                      if (matchesPrefix(spec, '@patchplane/core')) {
                        found.push(`layer_upward:${file}->${spec}`)
                      }
                    }
                  }

                  if (Str.startsWith('apps/web/')(file)) {
                    for (const spec of imports) {
                      for (const banned of FORBIDDEN_WEB_IMPORT_PREFIXES) {
                        if (matchesPrefix(spec, banned)) {
                          found.push(`web_isolation:${file}->${spec}`)
                        }
                      }
                    }
                  }
                }
                return found
              }),
            )

            yield* then(
              'zero vendor, intra-layer, or apps/web isolation violations exist',
              Effect.sync(() => {
                expect(allFiles.length).toBeGreaterThan(0)
                expect(violations).toEqual([])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given all production effect/ui files under apps/web/src, When their AST is scanned for untrusted style, attrs, and event-handler sinks (S-09), Then zero unsafe sinks exist',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const webFiles = yield* given(
              'all production source files under apps/web/src/',
              WorkspaceSnapshot.pipe(
                Effect.map((allFiles) =>
                  Arr.filter(
                    allFiles,
                    ({ file }) =>
                      Str.startsWith('apps/web/src/')(file) &&
                      isProductionSourceFile(file),
                  ),
                ),
              ),
            )

            const sinkViolations = yield* when(
              'production web views are parsed with oxc-parser and checked for unsafe .style(), .attrs(), and .attr(style/srcdoc/on*) calls',
              Effect.sync(() => {
                const found: Array<string> = []
                for (const { file, source } of webFiles) {
                  for (const violation of scanWebAstForUnsafeSinks(
                    file,
                    source,
                  )) {
                    found.push(violation)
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
      'Given the Phase-0 infra security policies and Effect boundary registry, When decoded and evaluated against S-01, S-09, and S-13 invariants, Then Hyperdrive no-cache/TLS/RLS, disabled workers.dev, separate eTLD+1 artifact origin, and exact registered Promise exceptions hold',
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
              'every normative infra default and registered boundary exception contract holds',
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
                expect(decodedRegistry.exceptions).toEqual([
                  {
                    id: 'simplewebauthn-server-promises',
                    file: 'packages/plugins/src/webauthn/simplewebauthn-verifier.ts',
                    symbol: 'SimpleWebAuthnVerifierLive',
                    kind: 'try-promise',
                    expectedCount: 4,
                  },
                ])
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given the Phase-1 PostgreSQL migration and RLS transaction helper, When checked for tenant isolation and active-attempt locking invariants, Then EVERY created table is registered in TENANT_SCOPED_TABLES and has ENABLE+FORCE RLS with NULLIF-guarded per-table policies and transaction-scoped set_config',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const files = yield* given(
              'all PostgreSQL migration SQL files and the RLS helper source',
              Effect.all(
                {
                  migrationSql: Effect.forEach(MIGRATION_PATHS, readRepoFile, {
                    concurrency: 4,
                  }).pipe(Effect.map(Arr.join('\n'))),
                  rlsHelper: readRepoFile(
                    'packages/plugins/src/postgres/rls.ts',
                  ),
                },
                { concurrency: 2 },
              ),
            )

            const missingControls = yield* when(
              'every CREATE TABLE in the migration is verified in TENANT_SCOPED_TABLES with per-table ENABLE+FORCE RLS and NULLIF policies, and the RLS helper is checked for transaction-scoped set_config',
              Effect.sync(() => {
                const missing: Array<string> = []
                const tablePattern =
                  /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*\(/gi
                let match = tablePattern.exec(files.migrationSql)
                while (match !== null) {
                  const tableName = match[1]
                  if (
                    tableName !== undefined &&
                    !Arr.contains(TENANT_SCOPED_TABLES, tableName)
                  ) {
                    missing.push(`unregistered_table:${tableName}`)
                  }
                  match = tablePattern.exec(files.migrationSql)
                }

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
                  const policyPattern = new RegExp(
                    `CREATE POLICY\\s+tenant_isolation_${table}\\s+ON\\s+${table}\\s+USING\\s*\\(organization_id\\s*=\\s*NULLIF\\(current_setting\\('app\\.current_org_id',\\s*true\\),\\s*''\\)\\)\\s+WITH CHECK\\s*\\(organization_id\\s*=\\s*NULLIF\\(current_setting\\('app\\.current_org_id',\\s*true\\),\\s*''\\)\\);`,
                  )
                  if (!policyPattern.test(files.migrationSql)) {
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
              'zero unregistered tables, RLS, or fencing controls are missing',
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
                  allFiles: WorkspaceSnapshot.pipe(
                    Effect.map((entries) => Arr.map(entries, (e) => e.file)),
                  ),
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

    it.effect(
      'Given Phase-2B workflows and PersistedQueue services, When scanned for reference-only workflow schemas and banned untilExecuted deduplication, Then zero untilExecuted strings or raw untrusted payload fields exist',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const entries = yield* given(
              'all workspace files in packages/core/src/workflows and QueueDeadLetterService',
              WorkspaceSnapshot,
            )

            const findings = yield* when(
              'workflow and queue source files are inspected for untilExecuted and raw untrusted/credential fields',
              Effect.sync(() => {
                const violations: Array<string> = []
                const bannedWorkflowFields = [
                  'proposalText',
                  'commentBody',
                  'rawDiff',
                  'authorization:',
                  'cookie:',
                  'bearerToken',
                  'privateKey',
                ]
                for (const entry of entries) {
                  if (
                    Str.startsWith('packages/core/src/workflows/')(
                      entry.file,
                    ) &&
                    !Str.endsWith('.test.ts')(entry.file)
                  ) {
                    for (const field of bannedWorkflowFields) {
                      if (Str.includes(field)(entry.source)) {
                        violations.push(`workflow_field:${entry.file}:${field}`)
                      }
                    }
                  }
                  if (
                    (Str.startsWith('packages/core/src/')(entry.file) ||
                      Str.startsWith('packages/plugins/src/')(entry.file) ||
                      Str.startsWith('apps/')(entry.file)) &&
                    !Str.endsWith('.test.ts')(entry.file) &&
                    /deduplicate\s*:\s*['"]untilExecuted['"]/.test(entry.source)
                  ) {
                    violations.push(`banned_until_executed:${entry.file}`)
                  }
                }
                return violations
              }),
            )

            yield* then(
              'zero workflow reference-only or queue deduplication violations exist',
              Effect.sync(() => {
                expect(findings).toEqual([])
              }),
            )
          }),
        ),
    )
  })
})
