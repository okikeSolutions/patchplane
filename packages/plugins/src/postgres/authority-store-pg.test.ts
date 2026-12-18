import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Reactivity from 'effect/reactivity/Reactivity'
import * as Ref from 'effect/Ref'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { SqlClient, type SqlConnection, Statement } from 'effect/sql'
import * as Stream from 'effect/Stream'
import * as Str from 'effect/String'
import { AuthorityStore } from '@patchplane/core/ports/AuthorityStore'
import {
  computeWebAuthnChallengeDigest,
  LIVE_PERMISSION_MAX_AGE_MS,
  type StoredCommandRecord,
} from '@patchplane/domain/authority'
import {
  AttemptId,
  AuthorizationReceiptId,
  CommandId,
  CommitSha,
  DecisionId,
  GitHubUserId,
  InstallationId,
  makeChangeRequestKey,
  McpGrantId,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import { AuthorityStorePgLive } from './authority-store-pg.ts'

interface ExecutedStatement {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

interface FakePgHandler {
  readonly onQuery: (
    sql: string,
    params: ReadonlyArray<unknown>,
  ) => ReadonlyArray<Record<string, unknown>>
}

const makeFakePgSqlClient = (handler: FakePgHandler) =>
  Effect.gen(function* () {
    const logRef = yield* Ref.make<ReadonlyArray<ExecutedStatement>>([])

    const runQuery = (sqlText: string, params: ReadonlyArray<unknown>) =>
      Ref.update(logRef, (prev) => [...prev, { sql: sqlText, params }]).pipe(
        Effect.as(handler.onQuery(sqlText, params)),
      )

    const connection: SqlConnection.Connection = {
      execute: (sqlText, params) => runQuery(sqlText, params),
      executeRaw: (sqlText, params) => runQuery(sqlText, params),
      executeUnprepared: (sqlText, params) => runQuery(sqlText, params),
      executeStream: (sqlText, params) =>
        Stream.fromIterableEffect(runQuery(sqlText, params)),
      executeValues: (sqlText, params) =>
        runQuery(sqlText, params).pipe(Effect.as([])),
      executeValuesUnprepared: (sqlText, params) =>
        runQuery(sqlText, params).pipe(Effect.as([])),
    }

    const compiler = Statement.makeCompiler({
      dialect: 'pg',
      placeholder: (index) => `$${index}`,
      onIdentifier: (id) => `"${id}"`,
      onRecordUpdate: () => ['', []],
      onCustom: () => ['', []],
    })

    const layer = Layer.effect(
      SqlClient.SqlClient,
      SqlClient.make({
        acquirer: Effect.succeed(connection),
        compiler,
        driver: 'pg',
        spanAttributes: [],
      }),
    ).pipe(Layer.provide(Reactivity.layer))

    return {
      layer,
      statements: Ref.get(logRef),
    } as const
  })

const ORG_ID = OrganizationId.make('org_pg_test')
const REPO_ID = RepositoryNodeId.make('R_pg_repo')
const CR_KEY = makeChangeRequestKey({
  organizationId: ORG_ID,
  installationId: InstallationId.make('777'),
  repositoryNodeId: REPO_ID,
  pullRequestNumber: PullRequestNumber.make(42),
})
const USER_ID = UserId.make('user_pg_maintainer')
const CMD_ID = CommandId.make('cmd_pg_1')
const DEC_ID = DecisionId.make('dec_pg_1')
const CHALLENGE_ID = WebAuthnChallengeId.make('chal_pg_1')
const CRED_ID = WebAuthnCredentialId.make('cred_pg_1')
const GRANT_ID = McpGrantId.make('grant_pg_1')
const DIGEST = Sha256Hex.make(Str.repeat(64)('a'))
const HEAD_SHA = CommitSha.make(Str.repeat(40)('b'))
const TARBALL_SHA = Sha256Hex.make(Str.repeat(64)('c'))

const TimestampMs = Schema.Int.check(
  Schema.isBetween({ minimum: 1_700_000_000_000, maximum: 2_000_000_000_000 }),
)
const LargeGitHubId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 9_000_000_000 }),
)
const HighUint32SignCount = Schema.Int.check(
  Schema.isBetween({ minimum: 2_147_483_648, maximum: 4_294_967_295 }),
)

describe('AuthorityStorePgLive PostgreSQL Wire & Locking Scenarios', () => {
  it.effect.prop(
    'AuthorityStorePgLive decodes PostgreSQL BIGINT int8 decimal strings for timestamps, GitHub IDs, and uint32 WebAuthn signCount',
    {
      timestampMs: TimestampMs,
      githubUserId: LargeGitHubId,
      signCount: HighUint32SignCount,
    },
    ({ timestampMs, githubUserId, signCount }) =>
      Effect.gen(function* () {
        const fakePg = yield* makeFakePgSqlClient({
          onQuery: (sqlText) => {
            if (Str.includes('FROM change_request_commands')(sqlText)) {
              return [
                {
                  command_id: CMD_ID,
                  decision_id: DEC_ID,
                  organization_id: ORG_ID,
                  change_request_key: CR_KEY,
                  action_kind: 'delegated_config_update',
                  status: 'queued',
                  actor_user_id: USER_ID,
                  actor_surface: 'mcp',
                  actor_github_user_id: String(githubUserId),
                  actor_oauth_client_id: 'oauth_pg_client',
                  actor_token_id: 'tok_pg_1',
                  actor_mcp_grant_id: GRANT_ID,
                  expected_decision_version: 0,
                  proposal_version_digest: DIGEST,
                  config_key: 'report_verbosity',
                  permission_level: 'maintain',
                  permission_verified_at_ms: String(timestampMs),
                  created_at_ms: String(timestampMs - 500),
                },
              ]
            }
            if (Str.includes('FROM webauthn_credentials')(sqlText)) {
              return [
                {
                  credential_id: CRED_ID,
                  organization_id: ORG_ID,
                  user_id: USER_ID,
                  rp_id: 'inbox.patchplane.dev',
                  public_key: new Uint8Array([0xa5, 0x01, 0x02]),
                  sign_count: String(signCount),
                },
              ]
            }
            return []
          },
        })

        const result = yield* AuthorityStorePgLive.pipe(
          Layer.provide(fakePg.layer),
          Layer.build,
          Effect.flatMap((services) =>
            Effect.gen(function* () {
              const store = yield* AuthorityStore
              const cmdOpt = yield* store.getCommand({
                organizationId: ORG_ID,
                commandId: CMD_ID,
              })
              const credOpt = yield* store.getWebAuthnCredential({
                organizationId: ORG_ID,
                userId: USER_ID,
                credentialId: CRED_ID,
              })
              return { cmdOpt, credOpt }
            }).pipe(Effect.provide(services)),
          ),
          Effect.scoped,
        )

        expect(Option.isSome(result.cmdOpt)).toBe(true)
        if (Option.isSome(result.cmdOpt)) {
          expect(result.cmdOpt.value.permissionVerifiedAtMs).toBe(timestampMs)
          expect(result.cmdOpt.value.createdAtMs).toBe(timestampMs - 500)
          expect(result.cmdOpt.value.actor.githubUserId).toBe(
            GitHubUserId.make(githubUserId),
          )
          expect(result.cmdOpt.value.actor.tokenId).toBe('tok_pg_1')
        }
        expect(Option.isSome(result.credOpt)).toBe(true)
        if (Option.isSome(result.credOpt)) {
          expect(result.credOpt.value.signCount).toBe(signCount)
        }
      }),
    { arbitrary: { runs: 15 } },
  )

  it.effect(
    'Given a read-only snapshot request, When getChangeRequestSnapshot runs, Then it sets transaction-scoped RLS and never takes FOR UPDATE',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const fakePg = yield* given(
            'a Postgres wire fake returning a change_requests version row',
            makeFakePgSqlClient({
              onQuery: (sqlText) => {
                if (Str.includes('FROM change_requests')(sqlText)) {
                  return [{ decision_version: 3, attempt_generation: 2 }]
                }
                return []
              },
            }),
          )

          const outcome = yield* when(
            'AuthorityStorePgLive executes getChangeRequestSnapshot',
            AuthorityStorePgLive.pipe(
              Layer.provide(fakePg.layer),
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const store = yield* AuthorityStore
                  const snapshot = yield* store.getChangeRequestSnapshot({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                  })
                  const statements = yield* fakePg.statements
                  return { snapshot, statements }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'transaction-scoped set_config is applied and FOR UPDATE is never acquired on the read path',
            Effect.sync(() => {
              expect(outcome.snapshot.decisionVersion).toBe(3)
              const sqlTexts = Arr.map(outcome.statements, (s) => s.sql)
              expect(
                Arr.some(sqlTexts, (s) =>
                  Str.includes("set_config('app.current_org_id'")(s),
                ),
              ).toBe(true)
              expect(
                Arr.some(sqlTexts, (s) => Str.includes('FOR UPDATE')(s)),
              ).toBe(false)
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given a verification attempt claim, When claimActiveAttempt runs, Then it upserts and locks change_requests BEFORE checking verification_attempts',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const fakePg = yield* given(
            'a Postgres wire fake returning current generation 1 and a queued start command',
            makeFakePgSqlClient({
              onQuery: (sqlText) => {
                if (Str.includes('FROM change_requests')(sqlText)) {
                  return [{ decision_version: 4, attempt_generation: 1 }]
                }
                if (Str.includes('UPDATE change_request_commands')(sqlText)) {
                  return [{ command_id: CMD_ID }]
                }
                return []
              },
            }),
          )

          const outcome = yield* when(
            'AuthorityStorePgLive claims an active verification attempt',
            AuthorityStorePgLive.pipe(
              Layer.provide(fakePg.layer),
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const store = yield* AuthorityStore
                  const claimed = yield* store.claimActiveAttempt({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    commandId: CMD_ID,
                    commandSurface: 'github',
                    attemptId: AttemptId.make('att_pg_1'),
                    headSha: HEAD_SHA,
                    tarballSha256: TARBALL_SHA,
                  })
                  const statements = yield* fakePg.statements
                  return { claimed, statements }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'change_requests is upserted and locked via FOR UPDATE before checking verification_attempts',
            Effect.sync(() => {
              expect(outcome.claimed.decisionVersion).toBe(4)
              expect(outcome.claimed.attempt.generation).toBe(2)

              const sqlTexts = Arr.map(outcome.statements, (s) => s.sql)
              const upsertIdx = Option.getOrElse(
                Arr.findFirstIndex(sqlTexts, (s) =>
                  Str.includes('INSERT INTO change_requests')(s),
                ),
                () => -1,
              )
              const lockIdx = Option.getOrElse(
                Arr.findFirstIndex(sqlTexts, (s) =>
                  Str.includes('FOR UPDATE')(s),
                ),
                () => -1,
              )
              const activeCheckIdx = Option.getOrElse(
                Arr.findFirstIndex(sqlTexts, (s) =>
                  Str.includes('FROM verification_attempts')(s),
                ),
                () => -1,
              )
              expect(upsertIdx).toBeGreaterThan(-1)
              expect(lockIdx).toBeGreaterThan(upsertIdx)
              expect(activeCheckIdx).toBeGreaterThan(lockIdx)
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given a WebAuthn decision commit, When commitAuthorizedDecision runs, Then it upserts change_requests, enforces atomic challenge and signCount predicates, and records web_inbox surface',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const confirmingUser = UserId.make('user_maintainer_confirming')
          const fakePg = yield* given(
            'a Postgres wire fake accepting challenge consumption, monotonic signCount update, and command approval',
            makeFakePgSqlClient({
              onQuery: (sqlText) =>
                Match.value(sqlText).pipe(
                  Match.when(Str.includes('FROM change_requests'), () => [
                    { decision_version: 0, attempt_generation: 0 },
                  ]),
                  Match.when(Str.includes('UPDATE webauthn_challenges'), () => [
                    { challenge_id: CHALLENGE_ID },
                  ]),
                  Match.when(
                    Str.includes('UPDATE webauthn_credentials'),
                    () => [{ credential_id: CRED_ID }],
                  ),
                  Match.when(
                    Str.includes('UPDATE change_request_commands'),
                    () => [{ command_id: CMD_ID }],
                  ),
                  Match.orElse(() => []),
                ),
            }),
          )

          const outcome = yield* when(
            'AuthorityStorePgLive commits the WebAuthn-confirmed human decision',
            AuthorityStorePgLive.pipe(
              Layer.provide(fakePg.layer),
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const store = yield* AuthorityStore
                  const nowMs = 1_797_278_217_439
                  const command: StoredCommandRecord = {
                    commandId: CMD_ID,
                    decisionId: DEC_ID,
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    actionKind: 'requirement_approval',
                    status: 'pending_webauthn',
                    actor: {
                      userId: UserId.make('user_agent_initiator'),
                      organizationId: ORG_ID,
                      surface: 'mcp',
                    },
                    expectedDecisionVersion: 0,
                    proposalVersionDigest: computeWebAuthnChallengeDigest({
                      commandId: CMD_ID,
                      actionKind: 'requirement_approval',
                      expectedDecisionVersion: 0,
                      proposalVersionDigest: DIGEST,
                      actorUserId: confirmingUser,
                      changeRequestKey: CR_KEY,
                      nonce: 'nonce_1',
                      expiresAtMs: nowMs + 60_000,
                    }),
                    permissionLevel: 'maintain',
                    permissionVerifiedAtMs: nowMs - 1_000,
                    createdAtMs: nowMs - 5_000,
                  }
                  const committed = yield* store.commitAuthorizedDecision({
                    organizationId: ORG_ID,
                    command,
                    confirmingActorUserId: confirmingUser,
                    receiptSurface: 'web_inbox',
                    receiptId: AuthorizationReceiptId.make('rcpt_pg_1'),
                    verifiedPermission: 'maintain',
                    verifiedPermissionAtMs: nowMs - 1_000,
                    livePermissionMaxAgeMs: LIVE_PERMISSION_MAX_AGE_MS,
                    committedAtMs: nowMs,
                    requirePendingWebAuthn: true,
                    webauthnChallengeId: CHALLENGE_ID,
                    webauthnCredentialId: CRED_ID,
                    expectedSignCount: 5,
                    nextSignCount: 6,
                  })
                  const statements = yield* fakePg.statements
                  return { committed, statements }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'the receipt attributes the confirming maintainer on web_inbox and SQL updates enforce expiry and monotonic signCount',
            Effect.sync(() => {
              expect(outcome.committed.decisionVersion).toBe(1)
              expect(outcome.committed.receipt.surface).toBe('web_inbox')
              expect(outcome.committed.receipt.actorUserId).toBe(confirmingUser)

              const sqlTexts = Arr.map(outcome.statements, (s) => s.sql)
              expect(
                Arr.some(sqlTexts, (s) =>
                  Str.includes('INSERT INTO change_requests')(s),
                ),
              ).toBe(true)
              expect(
                Arr.some(
                  sqlTexts,
                  (s) =>
                    Str.includes('UPDATE webauthn_challenges')(s) &&
                    Str.includes('expires_at_ms >=')(s),
                ),
              ).toBe(true)
              expect(
                Arr.some(
                  sqlTexts,
                  (s) =>
                    Str.includes('UPDATE webauthn_credentials')(s) &&
                    Str.includes('::bigint > sign_count')(s) &&
                    Str.includes('AND sign_count = $')(s),
                ),
              ).toBe(true)
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given a stale permission timestamp, When commitAuthorizedDecision runs inside Postgres tx, Then it fails with stale_github_permission without issuing writes',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const fakePg = yield* given(
            'a Postgres wire fake recording executed statements',
            makeFakePgSqlClient({
              onQuery: () => [],
            }),
          )

          const outcome = yield* when(
            'commitAuthorizedDecision is invoked with a 60s-old verifiedPermissionAtMs',
            AuthorityStorePgLive.pipe(
              Layer.provide(fakePg.layer),
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const store = yield* AuthorityStore
                  const nowMs = 1_797_278_217_439
                  const command: StoredCommandRecord = {
                    commandId: CMD_ID,
                    decisionId: DEC_ID,
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    actionKind: 'delegated_config_update',
                    status: 'queued',
                    actor: {
                      userId: USER_ID,
                      organizationId: ORG_ID,
                      surface: 'cli',
                    },
                    expectedDecisionVersion: 0,
                    proposalVersionDigest: DIGEST,
                    configKey: 'report_verbosity',
                    permissionLevel: 'maintain',
                    permissionVerifiedAtMs: nowMs - 60_000,
                    createdAtMs: nowMs - 60_000,
                  }
                  const exit = yield* Effect.exit(
                    store.commitAuthorizedDecision({
                      organizationId: ORG_ID,
                      command,
                      confirmingActorUserId: USER_ID,
                      receiptSurface: 'cli',
                      receiptId: AuthorizationReceiptId.make('rcpt_pg_stale'),
                      verifiedPermission: 'maintain',
                      verifiedPermissionAtMs: nowMs - 60_000,
                      livePermissionMaxAgeMs: LIVE_PERMISSION_MAX_AGE_MS,
                      committedAtMs: nowMs,
                    }),
                  )
                  const statements = yield* fakePg.statements
                  return { exit, statements }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'the transaction fails with stale_github_permission and never inserts an authorization receipt',
            Effect.sync(() => {
              expect(Exit.isFailure(outcome.exit)).toBe(true)
              if (Exit.isFailure(outcome.exit)) {
                const found = Cause.findError(outcome.exit.cause)
                expect(Result.isSuccess(found)).toBe(true)
                if (Result.isSuccess(found)) {
                  expect(found.success._tag).toBe('AuthorizationDeniedError')
                  if (found.success._tag === 'AuthorizationDeniedError') {
                    expect(found.success.reason).toBe('stale_github_permission')
                  }
                }
              }
              const sqlTexts = Arr.map(outcome.statements, (s) => s.sql)
              expect(
                Arr.some(sqlTexts, (s) =>
                  Str.includes('INSERT INTO authorization_receipts')(s),
                ),
              ).toBe(false)
            }),
          )
        }),
      ),
  )
})
