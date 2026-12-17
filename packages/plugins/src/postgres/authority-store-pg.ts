import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { SqlClient, SqlSchema } from 'effect/sql'
import {
  AuthorityStore,
  type AuthorityStoreShape,
} from '@patchplane/core/ports/AuthorityStore'
import {
  AttemptStatus,
  CommandActionKind,
  DecisionStatus,
  DelegatedMcpAllowedConfigKey,
  type InboxEvent,
  InboxEventType,
  RepositoryPermissionLevel,
  type StoredCommandRecord,
  type WebAuthnAssertionProof,
  type WebAuthnChallengeRecord,
} from '@patchplane/domain/authority'
import {
  ActiveAttemptConflictError,
  AuthorizationDeniedError,
  StaleVersionConflictError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  AttemptId,
  ChangeRequestKey,
  CommandId,
  CommitSha,
  DecisionId,
  GitHubUserId,
  InterfaceSurface,
  McpGrantId,
  OrganizationId,
  parseChangeRequestKey,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'
import { withTenantTransaction } from './rls.ts'

/**
 * PostgreSQL `BIGINT` (`int8`) columns are returned as decimal strings by
 * `@effect/sql-pg` (and as numbers by in-process drivers). Decode both cleanly.
 */
const PgBigIntFinite = Schema.Union([Schema.Finite, Schema.FiniteFromString])

const PgBigIntGitHubUserId = PgBigIntFinite.pipe(Schema.decodeTo(GitHubUserId))

const WEBAUTHN_UINT32_MAX = 4_294_967_295

const PgBigIntSignCount = PgBigIntFinite.pipe(
  Schema.decodeTo(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(WEBAUTHN_UINT32_MAX),
    ),
  ),
)

const CommandRowSchema = Schema.Struct({
  command_id: CommandId,
  decision_id: DecisionId,
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  action_kind: CommandActionKind,
  status: DecisionStatus,
  actor_user_id: UserId,
  actor_surface: InterfaceSurface,
  actor_github_user_id: Schema.NullOr(PgBigIntGitHubUserId),
  actor_oauth_client_id: Schema.NullOr(Schema.NonEmptyString),
  actor_token_id: Schema.NullOr(Schema.NonEmptyString),
  actor_mcp_grant_id: Schema.NullOr(McpGrantId),
  expected_decision_version: Schema.Int,
  proposal_version_digest: Sha256Hex,
  config_key: Schema.NullOr(Schema.NonEmptyString),
  permission_level: RepositoryPermissionLevel,
  permission_verified_at_ms: PgBigIntFinite,
  created_at_ms: PgBigIntFinite,
})

const PermissionRowSchema = Schema.Struct({
  permission_level: RepositoryPermissionLevel,
  verified_at_ms: PgBigIntFinite,
})

const ChallengeRowSchema = Schema.Struct({
  challenge_id: WebAuthnChallengeId,
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  command_id: CommandId,
  actor_user_id: UserId,
  rp_id: Schema.NonEmptyString,
  nonce: Schema.NonEmptyString,
  expected_digest: Sha256Hex,
  created_at_ms: PgBigIntFinite,
  expires_at_ms: PgBigIntFinite,
  consumed_at_ms: Schema.NullOr(PgBigIntFinite),
  proof_credential_id: Schema.NullOr(WebAuthnCredentialId),
  proof_rp_id: Schema.NullOr(Schema.NonEmptyString),
  proof_user_verified: Schema.NullOr(Schema.Boolean),
  proof_sign_count: Schema.NullOr(PgBigIntSignCount),
  proof_presented_digest: Schema.NullOr(Sha256Hex),
})

const CredentialRowSchema = Schema.Struct({
  credential_id: WebAuthnCredentialId,
  organization_id: OrganizationId,
  user_id: UserId,
  rp_id: Schema.NonEmptyString,
  public_key: Schema.Uint8Array,
  sign_count: PgBigIntSignCount,
})

const McpGrantRowSchema = Schema.Struct({
  grant_id: McpGrantId,
  organization_id: OrganizationId,
  repository_node_id: RepositoryNodeId,
  change_request_key: ChangeRequestKey,
  granted_by_user_id: UserId,
  oauth_client_id: Schema.NonEmptyString,
  token_id: Schema.NonEmptyString,
  allowed_keys_json: DelegatedMcpAllowedConfigKey.pipe(
    Schema.Array,
    Schema.fromJsonString,
  ),
  max_calls: Schema.Int,
  used_calls: Schema.Int,
  idle_timeout_ms: PgBigIntFinite,
  expires_at_ms: PgBigIntFinite,
  idle_expires_at_ms: PgBigIntFinite,
  revoked_at_ms: Schema.NullOr(PgBigIntFinite),
})

const VersionRowSchema = Schema.Struct({
  decision_version: Schema.Int,
  attempt_generation: Schema.Int,
})

const AttemptRowSchema = Schema.Struct({
  attempt_id: AttemptId,
  generation: Schema.Int,
  head_sha: CommitSha,
  tarball_sha256: Sha256Hex,
  status: AttemptStatus,
})

const PendingDecisionRowSchema = Schema.Struct({
  decision_id: DecisionId,
  command_id: CommandId,
  action_kind: CommandActionKind,
  status: DecisionStatus,
  proposal_version_digest: Sha256Hex,
  actor_surface: InterfaceSurface,
})

const InboxVersionRowSchema = Schema.Struct({
  inbox_version: Schema.Int,
})

const InboxEventRowSchema = Schema.Struct({
  inbox_version: Schema.Int,
  organization_id: OrganizationId,
  repository_node_id: RepositoryNodeId,
  change_request_key: ChangeRequestKey,
  decision_version: Schema.Int,
  attempt_generation: Schema.NullOr(Schema.Int),
  event_type: InboxEventType,
  emitted_at_ms: PgBigIntFinite,
})

const ExistsRowSchema = Schema.Struct({
  present: Schema.Boolean,
})

const mapStorageError = (operation: string) =>
  Effect.mapError((err: { readonly _tag: string }) =>
    StoragePersistenceError.make({
      operation,
      errorTag: err._tag,
    }),
  )

const toStoredCommand = (
  row: typeof CommandRowSchema.Type,
): StoredCommandRecord => {
  const actor: {
    userId: typeof row.actor_user_id
    organizationId: typeof row.organization_id
    surface: typeof row.actor_surface
    githubUserId?: NonNullable<typeof row.actor_github_user_id>
    oauthClientId?: NonNullable<typeof row.actor_oauth_client_id>
    tokenId?: NonNullable<typeof row.actor_token_id>
    mcpGrantId?: NonNullable<typeof row.actor_mcp_grant_id>
  } = {
    userId: row.actor_user_id,
    organizationId: row.organization_id,
    surface: row.actor_surface,
  }
  if (row.actor_github_user_id !== null) {
    actor.githubUserId = row.actor_github_user_id
  }
  if (row.actor_oauth_client_id !== null) {
    actor.oauthClientId = row.actor_oauth_client_id
  }
  if (row.actor_token_id !== null) {
    actor.tokenId = row.actor_token_id
  }
  if (row.actor_mcp_grant_id !== null) {
    actor.mcpGrantId = row.actor_mcp_grant_id
  }
  const base: StoredCommandRecord = {
    commandId: row.command_id,
    decisionId: row.decision_id,
    organizationId: row.organization_id,
    changeRequestKey: row.change_request_key,
    actionKind: row.action_kind,
    status: row.status,
    actor,
    expectedDecisionVersion: row.expected_decision_version,
    proposalVersionDigest: row.proposal_version_digest,
    permissionLevel: row.permission_level,
    permissionVerifiedAtMs: row.permission_verified_at_ms,
    createdAtMs: row.created_at_ms,
  }
  if (row.config_key === null) {
    return base
  }
  return { ...base, configKey: row.config_key }
}

const toInboxEvent = (row: typeof InboxEventRowSchema.Type): InboxEvent => {
  const base: InboxEvent = {
    inboxVersion: row.inbox_version,
    organizationId: row.organization_id,
    repositoryNodeId: row.repository_node_id,
    changeRequestKey: row.change_request_key,
    decisionVersion: row.decision_version,
    eventType: row.event_type,
    emittedAtMs: row.emitted_at_ms,
  }
  if (row.attempt_generation === null) {
    return base
  }
  return { ...base, attemptGeneration: row.attempt_generation }
}

/**
 * Portable PostgreSQL implementation of `AuthorityStore` built on abstract
 * `effect/sql/SqlClient` (runs identically on `@effect/sql-pg` over Neon +
 * Cloudflare Hyperdrive and self-hosted PostgreSQL 17).
 *
 * Every query executes inside `withTenantTransaction` using transaction-scoped
 * `SET LOCAL` (`set_config('app.current_org_id', orgId, true)`) with
 * `FORCE ROW LEVEL SECURITY` enabled on all tenant tables.
 *
 * @stability unstable
 */
export const AuthorityStorePgLive = Layer.effect(
  AuthorityStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const ensureChangeRequestRow = (input: {
      readonly organizationId: OrganizationId
      readonly changeRequestKey: ChangeRequestKey
      readonly nowMs: number
      readonly operation: string
    }) =>
      Effect.gen(function* () {
        const parsed = parseChangeRequestKey(input.changeRequestKey)
        if (Option.isNone(parsed)) {
          return yield* StoragePersistenceError.make({
            operation: input.operation,
            errorTag: 'InvalidChangeRequestKey',
          })
        }
        const parts = parsed.value
        yield* sql`INSERT INTO change_requests (
                     organization_id, change_request_key, installation_id,
                     repository_node_id, pull_request_number,
                     decision_version, attempt_generation, updated_at_ms
                   ) VALUES (
                     ${input.organizationId}, ${input.changeRequestKey}, ${parts.installationId},
                     ${parts.repositoryNodeId}, ${parts.pullRequestNumber},
                     0, 0, ${input.nowMs}
                   )
                   ON CONFLICT (organization_id, change_request_key) DO NOTHING`.pipe(
          mapStorageError(input.operation),
        )
        return undefined
      })

    const findCommand = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        commandId: CommandId,
      }),
      Result: CommandRowSchema,
      execute: (req) =>
        sql`SELECT command_id, decision_id, organization_id, change_request_key,
                   action_kind, status, actor_user_id, actor_surface,
                   actor_github_user_id, actor_oauth_client_id, actor_token_id,
                   actor_mcp_grant_id, expected_decision_version,
                   proposal_version_digest, config_key, permission_level,
                   permission_verified_at_ms, created_at_ms
            FROM change_request_commands
            WHERE organization_id = ${req.organizationId}
              AND command_id = ${req.commandId}`,
    })

    const findPermission = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        repositoryNodeId: RepositoryNodeId,
        userId: UserId,
      }),
      Result: PermissionRowSchema,
      execute: (req) =>
        sql`SELECT permission_level, verified_at_ms
            FROM repository_permissions_cache
            WHERE organization_id = ${req.organizationId}
              AND repository_node_id = ${req.repositoryNodeId}
              AND user_id = ${req.userId}`,
    })

    const findFreshOrgPermission = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        userId: UserId,
        minVerifiedAtMs: Schema.Finite,
      }),
      Result: ExistsRowSchema,
      execute: (req) =>
        sql`SELECT TRUE AS present
            FROM repository_permissions_cache
            WHERE organization_id = ${req.organizationId}
              AND user_id = ${req.userId}
              AND permission_level <> 'none'
              AND verified_at_ms >= ${req.minVerifiedAtMs}
            LIMIT 1`,
    })

    const findChallenge = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        challengeId: WebAuthnChallengeId,
      }),
      Result: ChallengeRowSchema,
      execute: (req) =>
        sql`SELECT challenge_id, organization_id, change_request_key, command_id,
                   actor_user_id, rp_id, nonce, expected_digest, created_at_ms,
                   expires_at_ms, consumed_at_ms, proof_credential_id, proof_rp_id,
                   proof_user_verified, proof_sign_count, proof_presented_digest
            FROM webauthn_challenges
            WHERE organization_id = ${req.organizationId}
              AND challenge_id = ${req.challengeId}`,
    })

    const findCredential = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        userId: UserId,
        credentialId: WebAuthnCredentialId,
      }),
      Result: CredentialRowSchema,
      execute: (req) =>
        sql`SELECT credential_id, organization_id, user_id, rp_id, public_key, sign_count
            FROM webauthn_credentials
            WHERE organization_id = ${req.organizationId}
              AND user_id = ${req.userId}
              AND credential_id = ${req.credentialId}`,
    })

    const findMcpGrant = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        grantId: McpGrantId,
      }),
      Result: McpGrantRowSchema,
      execute: (req) =>
        sql`SELECT grant_id, organization_id, repository_node_id, change_request_key,
                   granted_by_user_id, oauth_client_id, token_id, allowed_keys_json,
                   max_calls, used_calls, idle_timeout_ms, expires_at_ms,
                   idle_expires_at_ms, revoked_at_ms
            FROM mcp_delegated_grants
            WHERE organization_id = ${req.organizationId}
              AND grant_id = ${req.grantId}`,
    })

    const findChangeRequestVersionForUpdate = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
      }),
      Result: VersionRowSchema,
      execute: (req) =>
        sql`SELECT decision_version, attempt_generation
            FROM change_requests
            WHERE organization_id = ${req.organizationId}
              AND change_request_key = ${req.changeRequestKey}
            FOR UPDATE`,
    })

    const findChangeRequestVersionReadOnly = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
      }),
      Result: VersionRowSchema,
      execute: (req) =>
        sql`SELECT decision_version, attempt_generation
            FROM change_requests
            WHERE organization_id = ${req.organizationId}
              AND change_request_key = ${req.changeRequestKey}`,
    })

    const findActiveAttempt = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
      }),
      Result: AttemptRowSchema,
      execute: (req) =>
        sql`SELECT attempt_id, generation, head_sha, tarball_sha256, status
            FROM verification_attempts
            WHERE organization_id = ${req.organizationId}
              AND change_request_key = ${req.changeRequestKey}
              AND status IN ('pending', 'running')
            LIMIT 1`,
    })

    const findPendingDecisions = SqlSchema.findAll({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
      }),
      Result: PendingDecisionRowSchema,
      execute: (req) =>
        sql`SELECT decision_id, command_id, action_kind, status,
                   proposal_version_digest, actor_surface
            FROM change_request_commands
            WHERE organization_id = ${req.organizationId}
              AND change_request_key = ${req.changeRequestKey}
              AND status = 'pending_webauthn'
            ORDER BY created_at_ms ASC`,
    })

    const bumpInboxCursor = SqlSchema.findOne({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        emittedAtMs: Schema.Finite,
      }),
      Result: InboxVersionRowSchema,
      execute: (req) =>
        sql`INSERT INTO organization_inbox_cursors (organization_id, inbox_version, updated_at_ms)
            VALUES (${req.organizationId}, 1, ${req.emittedAtMs})
            ON CONFLICT (organization_id)
            DO UPDATE SET inbox_version = organization_inbox_cursors.inbox_version + 1,
                          updated_at_ms = ${req.emittedAtMs}
            RETURNING inbox_version`,
    })

    const findInboxCursor = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
      }),
      Result: InboxVersionRowSchema,
      execute: (req) =>
        sql`SELECT inbox_version
            FROM organization_inbox_cursors
            WHERE organization_id = ${req.organizationId}`,
    })

    const findInboxEventsAfter = SqlSchema.findAll({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        sinceVersion: Schema.Int,
        limit: Schema.Int,
      }),
      Result: InboxEventRowSchema,
      execute: (req) =>
        sql`SELECT inbox_version, organization_id, repository_node_id,
                   change_request_key, decision_version, attempt_generation,
                   event_type, emitted_at_ms
            FROM inbox_events
            WHERE organization_id = ${req.organizationId}
              AND inbox_version > ${req.sinceVersion}
            ORDER BY inbox_version ASC
            LIMIT ${req.limit}`,
    })

    const findSubscriberRevocation = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        actorUserId: UserId,
      }),
      Result: ExistsRowSchema,
      execute: (req) =>
        sql`SELECT TRUE AS present
            FROM inbox_subscriber_revocations
            WHERE organization_id = ${req.organizationId}
              AND actor_user_id = ${req.actorUserId}
            LIMIT 1`,
    })

    const service: AuthorityStoreShape = {
      getCommand: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findCommand(input).pipe(
            Effect.map(Option.map(toStoredCommand)),
          ),
        }).pipe(mapStorageError('AuthorityStorePg.getCommand')),

      checkLiveRepoPermission: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findPermission(input).pipe(
            Effect.map((maybe) => {
              if (Option.isNone(maybe)) {
                return { permission: 'none' as const, verifiedAtMs: 0 }
              }
              return {
                permission: maybe.value.permission_level,
                verifiedAtMs: maybe.value.verified_at_ms,
              }
            }),
          ),
        }).pipe(mapStorageError('AuthorityStorePg.checkLiveRepoPermission')),

      hasFreshOrgPermission: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findFreshOrgPermission({
            organizationId: input.organizationId,
            userId: input.userId,
            minVerifiedAtMs: input.nowMs - input.maxAgeMs,
          }).pipe(Effect.map(Option.isSome)),
        }).pipe(mapStorageError('AuthorityStorePg.hasFreshOrgPermission')),

      getWebAuthnChallenge: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findChallenge(input).pipe(
            Effect.map(
              Option.map((row): WebAuthnChallengeRecord => {
                const base: WebAuthnChallengeRecord = {
                  challengeId: row.challenge_id,
                  organizationId: row.organization_id,
                  changeRequestKey: row.change_request_key,
                  commandId: row.command_id,
                  actorUserId: row.actor_user_id,
                  rpId: row.rp_id,
                  nonce: row.nonce,
                  expectedDigest: row.expected_digest,
                  createdAtMs: row.created_at_ms,
                  expiresAtMs: row.expires_at_ms,
                }
                if (row.consumed_at_ms === null) {
                  return base
                }
                return { ...base, consumedAtMs: row.consumed_at_ms }
              }),
            ),
          ),
        }).pipe(mapStorageError('AuthorityStorePg.getWebAuthnChallenge')),

      getWebAuthnProofForChallenge: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findChallenge(input).pipe(
            Effect.map((maybe): Option.Option<WebAuthnAssertionProof> => {
              if (Option.isNone(maybe)) {
                return Option.none()
              }
              const row = maybe.value
              if (
                row.proof_credential_id === null ||
                row.proof_rp_id === null ||
                row.proof_user_verified === null ||
                row.proof_sign_count === null ||
                row.proof_presented_digest === null
              ) {
                return Option.none()
              }
              return Option.some({
                challengeId: row.challenge_id,
                credentialId: row.proof_credential_id,
                rpId: row.proof_rp_id,
                userVerified: row.proof_user_verified,
                signCount: row.proof_sign_count,
                presentedDigest: row.proof_presented_digest,
              })
            }),
          ),
        }).pipe(
          mapStorageError('AuthorityStorePg.getWebAuthnProofForChallenge'),
        ),

      getWebAuthnCredential: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findCredential(input).pipe(
            Effect.map(
              Option.map((row) => ({
                credentialId: row.credential_id,
                organizationId: row.organization_id,
                userId: row.user_id,
                rpId: row.rp_id,
                publicKey: row.public_key,
                signCount: row.sign_count,
              })),
            ),
          ),
        }).pipe(mapStorageError('AuthorityStorePg.getWebAuthnCredential')),

      registerWebAuthnCredential: ({ credential, createdAtMs }) =>
        withTenantTransaction({
          sql,
          organizationId: credential.organizationId,
          effect: sql`
            INSERT INTO webauthn_credentials (
              organization_id,
              user_id,
              credential_id,
              rp_id,
              public_key,
              sign_count,
              created_at_ms
            )
            VALUES (
              ${credential.organizationId},
              ${credential.userId},
              ${credential.credentialId},
              ${credential.rpId},
              ${credential.publicKey},
              ${credential.signCount}::bigint,
              ${createdAtMs}::bigint
            )
            ON CONFLICT (organization_id, user_id, credential_id) DO NOTHING
          `.pipe(Effect.asVoid),
        }).pipe(mapStorageError('AuthorityStorePg.registerWebAuthnCredential')),

      recordVerifiedWebAuthnProof: ({ organizationId, proof }) =>
        withTenantTransaction({
          sql,
          organizationId,
          effect: sql`
            UPDATE webauthn_challenges
            SET proof_credential_id = ${proof.credentialId},
                proof_rp_id = ${proof.rpId},
                proof_user_verified = ${proof.userVerified},
                proof_sign_count = ${proof.signCount}::bigint,
                proof_presented_digest = ${proof.presentedDigest}
            WHERE organization_id = ${organizationId}
              AND challenge_id = ${proof.challengeId}
              AND consumed_at_ms IS NULL
              AND proof_credential_id IS NULL
            RETURNING challenge_id
          `.pipe(
            Effect.mapError((err) =>
              StoragePersistenceError.make({
                operation: 'AuthorityStorePg.recordVerifiedWebAuthnProof',
                errorTag: err._tag,
              }),
            ),
            Effect.flatMap((rows) => {
              if (rows.length === 0) {
                return AuthorizationDeniedError.make({
                  reason: 'challenge_invalid_or_expired',
                  surface: 'web_inbox',
                })
              }
              return Effect.void
            }),
          ),
        }).pipe(
          Effect.catchTag('SqlError', (err) =>
            StoragePersistenceError.make({
              operation: 'AuthorityStorePg.recordVerifiedWebAuthnProof',
              errorTag: err._tag,
            }),
          ),
        ),

      getMcpGrant: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findMcpGrant(input).pipe(
            Effect.map(
              Option.map((row) => {
                const base = {
                  grantId: row.grant_id,
                  organizationId: row.organization_id,
                  repositoryNodeId: row.repository_node_id,
                  changeRequestKey: row.change_request_key,
                  grantedByUserId: row.granted_by_user_id,
                  oauthClientId: row.oauth_client_id,
                  tokenId: row.token_id,
                  allowedKeys: row.allowed_keys_json,
                  maxCalls: row.max_calls,
                  usedCalls: row.used_calls,
                  idleTimeoutMs: row.idle_timeout_ms,
                  expiresAtMs: row.expires_at_ms,
                  idleExpiresAtMs: row.idle_expires_at_ms,
                }
                if (row.revoked_at_ms === null) {
                  return base
                }
                return { ...base, revokedAtMs: row.revoked_at_ms }
              }),
            ),
          ),
        }).pipe(mapStorageError('AuthorityStorePg.getMcpGrant')),

      recordPendingDecision: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis
            yield* ensureChangeRequestRow({
              organizationId: input.organizationId,
              changeRequestKey: input.command.changeRequestKey,
              nowMs,
              operation: 'AuthorityStorePg.recordPendingDecision',
            })
            const versionOpt = yield* findChangeRequestVersionForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.command.changeRequestKey,
            }).pipe(mapStorageError('AuthorityStorePg.recordPendingDecision'))
            const currentVersion = Option.match(versionOpt, {
              onNone: () => 0,
              onSome: (row) => row.decision_version,
            })
            if (input.command.expectedDecisionVersion !== currentVersion) {
              return yield* StaleVersionConflictError.make({
                expectedVersion: input.command.expectedDecisionVersion,
                actualVersion: currentVersion,
              })
            }
            const updatedPending = yield* sql`UPDATE change_request_commands
                       SET status = 'pending_webauthn'
                       WHERE organization_id = ${input.organizationId}
                         AND command_id = ${input.command.commandId}
                         AND status IN ('queued', 'pending_webauthn')
                       RETURNING command_id`.pipe(
              mapStorageError('AuthorityStorePg.recordPendingDecision'),
            )
            if (updatedPending.length === 0) {
              return yield* AuthorizationDeniedError.make({
                reason: 'command_not_pending',
                surface: input.command.actor.surface,
              })
            }
            return {
              decisionVersion: currentVersion,
              status: 'pending_webauthn' as const,
            }
          }),
        }).pipe(
          Effect.catchTag('SqlError', (err) =>
            StoragePersistenceError.make({
              operation: 'AuthorityStorePg.recordPendingDecision',
              errorTag: err._tag,
            }),
          ),
        ),

      commitAuthorizedDecision: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            // Assert live GitHub permission freshness inside the commit transaction (S-04)
            if (
              input.committedAtMs - input.verifiedPermissionAtMs >
              input.livePermissionMaxAgeMs
            ) {
              return yield* AuthorizationDeniedError.make({
                reason: 'stale_github_permission',
                surface: input.receiptSurface,
              })
            }

            yield* ensureChangeRequestRow({
              organizationId: input.organizationId,
              changeRequestKey: input.command.changeRequestKey,
              nowMs: input.committedAtMs,
              operation: 'AuthorityStorePg.commitAuthorizedDecision',
            })
            const versionOpt = yield* findChangeRequestVersionForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.command.changeRequestKey,
            }).pipe(
              mapStorageError('AuthorityStorePg.commitAuthorizedDecision'),
            )
            const currentVersion = Option.match(versionOpt, {
              onNone: () => 0,
              onSome: (row) => row.decision_version,
            })
            if (input.command.expectedDecisionVersion !== currentVersion) {
              return yield* StaleVersionConflictError.make({
                expectedVersion: input.command.expectedDecisionVersion,
                actualVersion: currentVersion,
              })
            }

            if (input.webauthnChallengeId !== undefined) {
              const consumed = yield* sql`UPDATE webauthn_challenges
                           SET consumed_at_ms = ${input.committedAtMs}
                           WHERE organization_id = ${input.organizationId}
                             AND challenge_id = ${input.webauthnChallengeId}
                             AND command_id = ${input.command.commandId}
                             AND change_request_key = ${input.command.changeRequestKey}
                             AND actor_user_id = ${input.confirmingActorUserId}
                             AND consumed_at_ms IS NULL
                             AND expires_at_ms >= ${input.committedAtMs}
                           RETURNING challenge_id`.pipe(
                mapStorageError('AuthorityStorePg.consumeChallenge'),
              )
              if (consumed.length === 0) {
                return yield* AuthorizationDeniedError.make({
                  reason: 'challenge_invalid_or_expired',
                  surface: 'web_inbox',
                })
              }
            }

            if (
              input.webauthnCredentialId !== undefined &&
              input.nextSignCount !== undefined
            ) {
              const credentialId = input.webauthnCredentialId
              const nextSignCount = input.nextSignCount
              const updatedCred = yield* Match.value(
                input.expectedSignCount,
              ).pipe(
                Match.when(
                  Match.undefined,
                  () =>
                    sql`UPDATE webauthn_credentials
                         SET sign_count = ${nextSignCount}::bigint
                         WHERE organization_id = ${input.organizationId}
                           AND user_id = ${input.confirmingActorUserId}
                           AND credential_id = ${credentialId}
                           AND (
                             (sign_count = 0::bigint AND ${nextSignCount}::bigint = 0::bigint)
                             OR ${nextSignCount}::bigint > sign_count
                           )
                         RETURNING credential_id`,
                ),
                Match.orElse(
                  (expectedSignCount) =>
                    sql`UPDATE webauthn_credentials
                         SET sign_count = ${nextSignCount}::bigint
                         WHERE organization_id = ${input.organizationId}
                           AND user_id = ${input.confirmingActorUserId}
                           AND credential_id = ${credentialId}
                           AND sign_count = ${expectedSignCount}::bigint
                           AND (
                             (sign_count = 0::bigint AND ${nextSignCount}::bigint = 0::bigint)
                             OR ${nextSignCount}::bigint > sign_count
                           )
                         RETURNING credential_id`,
                ),
                mapStorageError('AuthorityStorePg.updateSignCount'),
              )
              if (updatedCred.length === 0) {
                return yield* AuthorizationDeniedError.make({
                  reason: 'webauthn_sign_count_rollback',
                  surface: 'web_inbox',
                })
              }
            }

            if (input.consumeMcpGrantId !== undefined) {
              const updatedGrant = yield* sql`UPDATE mcp_delegated_grants
                           SET used_calls = used_calls + 1,
                               idle_expires_at_ms = LEAST(expires_at_ms, ${input.committedAtMs}::bigint + idle_timeout_ms::bigint)
                           WHERE organization_id = ${input.organizationId}
                             AND grant_id = ${input.consumeMcpGrantId}
                             AND revoked_at_ms IS NULL
                             AND used_calls < max_calls
                             AND expires_at_ms >= ${input.committedAtMs}::bigint
                             AND idle_expires_at_ms >= ${input.committedAtMs}::bigint
                           RETURNING grant_id`.pipe(
                mapStorageError('AuthorityStorePg.consumeMcpGrant'),
              )
              if (updatedGrant.length === 0) {
                return yield* AuthorizationDeniedError.make({
                  reason: 'grant_invalid_or_revoked',
                  surface: 'mcp',
                })
              }
            }

            const requiredCommandStatus = Match.value(
              input.requirePendingWebAuthn === true,
            ).pipe(
              Match.when(true, () => 'pending_webauthn' as const),
              Match.when(false, () => 'queued' as const),
              Match.exhaustive,
            )
            const approvedCmd = yield* sql`UPDATE change_request_commands
                       SET status = 'approved'
                       WHERE organization_id = ${input.organizationId}
                         AND command_id = ${input.command.commandId}
                         AND status = ${requiredCommandStatus}
                       RETURNING command_id`.pipe(
              mapStorageError('AuthorityStorePg.markCommandApproved'),
            )
            if (approvedCmd.length === 0) {
              return yield* AuthorizationDeniedError.make({
                reason: 'command_not_pending',
                surface: input.receiptSurface,
              })
            }

            const nextVersion = currentVersion + 1
            yield* sql`UPDATE change_requests
                       SET decision_version = ${nextVersion},
                           updated_at_ms = ${input.committedAtMs}
                       WHERE organization_id = ${input.organizationId}
                         AND change_request_key = ${input.command.changeRequestKey}`.pipe(
              mapStorageError('AuthorityStorePg.bumpDecisionVersion'),
            )

            yield* sql`INSERT INTO authorization_receipts (
                         organization_id, receipt_id, change_request_key, command_id,
                         action_kind, actor_user_id, surface, decision_version,
                         verified_permission, verified_permission_at_ms,
                         webauthn_challenge_id, committed_at_ms
                       ) VALUES (
                         ${input.organizationId}, ${input.receiptId}, ${input.command.changeRequestKey},
                         ${input.command.commandId}, ${input.command.actionKind},
                         ${input.confirmingActorUserId}, ${input.receiptSurface},
                         ${nextVersion}, ${input.verifiedPermission}, ${input.verifiedPermissionAtMs},
                         ${input.webauthnChallengeId ?? null}, ${input.committedAtMs}
                       )`.pipe(
              mapStorageError('AuthorityStorePg.insertReceipt'),
            )

            const receiptBase = {
              receiptId: input.receiptId,
              organizationId: input.organizationId,
              changeRequestKey: input.command.changeRequestKey,
              commandId: input.command.commandId,
              actionKind: input.command.actionKind,
              actorUserId: input.confirmingActorUserId,
              surface: input.receiptSurface,
              decisionVersion: nextVersion,
              verifiedPermission: input.verifiedPermission,
              verifiedPermissionAtMs: input.verifiedPermissionAtMs,
              committedAtMs: input.committedAtMs,
            }
            const receipt = Option.match(
              Option.fromUndefinedOr(input.webauthnChallengeId),
              {
                onNone: () => receiptBase,
                onSome: (webauthnChallengeId) => ({
                  ...receiptBase,
                  webauthnChallengeId,
                }),
              },
            )
            return {
              decisionVersion: nextVersion,
              status: 'approved' as const,
              receipt,
            }
          }),
        }).pipe(
          Effect.catchTag('SqlError', (err) =>
            StoragePersistenceError.make({
              operation: 'AuthorityStorePg.commitAuthorizedDecision',
              errorTag: err._tag,
            }),
          ),
        ),

      claimActiveAttempt: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis
            // Upsert and lock the parent change_requests row FIRST to serialize concurrent claims
            yield* ensureChangeRequestRow({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs,
              operation: 'AuthorityStorePg.claimActiveAttempt',
            })
            const versionOpt = yield* findChangeRequestVersionForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            }).pipe(mapStorageError('AuthorityStorePg.readGeneration'))

            const consumedCmd = yield* sql`UPDATE change_request_commands
                       SET status = 'approved'
                       WHERE organization_id = ${input.organizationId}
                         AND command_id = ${input.commandId}
                         AND status = 'queued'
                       RETURNING command_id`.pipe(
              mapStorageError('AuthorityStorePg.consumeAttemptCommand'),
            )
            if (consumedCmd.length === 0) {
              return yield* AuthorizationDeniedError.make({
                reason: 'command_not_pending',
                surface: input.commandSurface,
              })
            }

            const active = yield* findActiveAttempt({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            }).pipe(mapStorageError('AuthorityStorePg.findActiveAttempt'))
            if (Option.isSome(active)) {
              return yield* ActiveAttemptConflictError.make({
                changeRequestKey: input.changeRequestKey,
                activeAttemptId: active.value.attempt_id,
                activeGeneration: active.value.generation,
              })
            }

            const decisionVersion = Option.match(versionOpt, {
              onNone: () => 0,
              onSome: (row) => row.decision_version,
            })
            const nextGeneration =
              Option.match(versionOpt, {
                onNone: () => 0,
                onSome: (row) => row.attempt_generation,
              }) + 1

            yield* sql`UPDATE change_requests
                       SET attempt_generation = ${nextGeneration},
                           updated_at_ms = ${nowMs}
                       WHERE organization_id = ${input.organizationId}
                         AND change_request_key = ${input.changeRequestKey}`.pipe(
              mapStorageError('AuthorityStorePg.bumpGeneration'),
            )
            yield* sql`INSERT INTO verification_attempts (
                         organization_id, attempt_id, change_request_key, generation,
                         head_sha, tarball_sha256, status, created_at_ms
                       ) VALUES (
                         ${input.organizationId}, ${input.attemptId}, ${input.changeRequestKey},
                         ${nextGeneration}, ${input.headSha}, ${input.tarballSha256},
                         'pending', ${nowMs}
                       )`.pipe(
              mapStorageError('AuthorityStorePg.insertAttempt'),
            )
            return {
              attempt: {
                attemptId: input.attemptId,
                generation: nextGeneration,
                headSha: input.headSha,
                tarballSha256: input.tarballSha256,
                status: 'pending' as const,
              },
              decisionVersion,
            }
          }),
        }).pipe(
          Effect.catchTag('SqlError', (err) =>
            StoragePersistenceError.make({
              operation: 'AuthorityStorePg.claimActiveAttempt',
              errorTag: err._tag,
            }),
          ),
        ),

      getChangeRequestSnapshot: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const versionOpt = yield* findChangeRequestVersionReadOnly(input)
            const activeOpt = yield* findActiveAttempt(input)
            const pendingRows = yield* findPendingDecisions(input)
            const decisionVersion = Option.match(versionOpt, {
              onNone: () => 0,
              onSome: (row) => row.decision_version,
            })
            const pendingDecisions = Arr.map(pendingRows, (row) => ({
              decisionId: row.decision_id,
              commandId: row.command_id,
              actionKind: row.action_kind,
              status: row.status,
              proposalVersionDigest: row.proposal_version_digest,
              initiatedBySurface: row.actor_surface,
            }))
            if (Option.isNone(activeOpt)) {
              return {
                changeRequestKey: input.changeRequestKey,
                organizationId: input.organizationId,
                decisionVersion,
                pendingDecisions,
              }
            }
            return {
              changeRequestKey: input.changeRequestKey,
              organizationId: input.organizationId,
              decisionVersion,
              activeAttempt: {
                attemptId: activeOpt.value.attempt_id,
                generation: activeOpt.value.generation,
                headSha: activeOpt.value.head_sha,
                tarballSha256: activeOpt.value.tarball_sha256,
                status: activeOpt.value.status,
              },
              pendingDecisions,
            }
          }),
        }).pipe(mapStorageError('AuthorityStorePg.getChangeRequestSnapshot')),

      publishInboxEvent: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            yield* ensureChangeRequestRow({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs: input.emittedAtMs,
              operation: 'AuthorityStorePg.publishInboxEvent',
            })
            const cursor = yield* bumpInboxCursor({
              organizationId: input.organizationId,
              emittedAtMs: input.emittedAtMs,
            }).pipe(mapStorageError('AuthorityStorePg.publishInboxEvent'))
            yield* sql`INSERT INTO inbox_events (
                         organization_id, inbox_version, repository_node_id,
                         change_request_key, decision_version, attempt_generation,
                         event_type, emitted_at_ms
                       ) VALUES (
                         ${input.organizationId}, ${cursor.inbox_version}, ${input.repositoryNodeId},
                         ${input.changeRequestKey}, ${input.decisionVersion},
                         ${input.attemptGeneration ?? null}, ${input.eventType}, ${input.emittedAtMs}
                       )`.pipe(
              mapStorageError('AuthorityStorePg.publishInboxEvent'),
            )
            return { inboxVersion: cursor.inbox_version }
          }),
        }).pipe(
          Effect.catchTag('SqlError', (err) =>
            StoragePersistenceError.make({
              operation: 'AuthorityStorePg.publishInboxEvent',
              errorTag: err._tag,
            }),
          ),
        ),

      getInboxEvents: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const cursorOpt = yield* findInboxCursor({
              organizationId: input.organizationId,
            })
            const inboxVersion = Option.match(cursorOpt, {
              onNone: () => 0,
              onSome: (row) => row.inbox_version,
            })
            const rows = yield* findInboxEventsAfter(input)
            return {
              inboxVersion,
              events: Arr.map(rows, toInboxEvent),
            }
          }),
        }).pipe(mapStorageError('AuthorityStorePg.getInboxEvents')),

      isSubscriberRevoked: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findSubscriberRevocation(input).pipe(
            Effect.map(Option.isSome),
          ),
        }).pipe(mapStorageError('AuthorityStorePg.isSubscriberRevoked')),

      revokeSubscriber: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: sql`INSERT INTO inbox_subscriber_revocations (
                        organization_id, actor_user_id, reason, revoked_at_ms
                      ) VALUES (
                        ${input.organizationId}, ${input.actorUserId},
                        ${input.reason}, ${input.revokedAtMs}
                      )
                      ON CONFLICT (organization_id, actor_user_id)
                      DO UPDATE SET reason = ${input.reason},
                                    revoked_at_ms = ${input.revokedAtMs}`.pipe(
            Effect.asVoid,
          ),
        }).pipe(mapStorageError('AuthorityStorePg.revokeSubscriber')),
    }

    return AuthorityStore.of(service)
  }),
)
