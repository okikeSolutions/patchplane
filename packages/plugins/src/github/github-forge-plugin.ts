import * as TimingSafeEqualNode from '@distilled.cloud/core/timing-safe-equal-node'
import * as GitHubRepos from '@distilled.cloud/github/repos'
import * as GitHubWebhooks from '@distilled.cloud/github/Webhooks'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import type * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  ForgeApiError,
  ForgeAuthorityPort,
  type ForgeAuthorityPortShape,
  ForgeWebhookError,
  type VerifiedIssueCommentEvent,
} from '@patchplane/core/ports/ForgeAuthorityPort'
import type { RepositoryPermissionLevel } from '@patchplane/domain/authority'
import {
  GitHubUserId,
  InstallationId,
  PullRequestNumber,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'

export interface GitHubForgeConfigShape {
  readonly webhookSecret: Redacted.Redacted
}

export class GitHubForgeConfig extends Context.Service<
  GitHubForgeConfig,
  GitHubForgeConfigShape
>()('@patchplane/plugins/github/github-forge-plugin/GitHubForgeConfig') {}

const RawGitHubIssueCommentPayloadSchema = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({
    id: Schema.Finite.pipe(
      Schema.check(Schema.isInt(), Schema.isGreaterThan(0)),
    ),
  }),
  repository: Schema.Struct({
    node_id: RepositoryNodeId,
    name: Schema.NonEmptyString,
    owner: Schema.Struct({
      login: Schema.NonEmptyString,
    }),
  }),
  issue: Schema.Struct({
    number: PullRequestNumber,
    pull_request: Schema.Unknown.pipe(Schema.NullOr, Schema.optional),
  }),
  comment: Schema.Struct({
    id: Schema.Int.check(Schema.isGreaterThan(0)),
    user: Schema.Struct({
      id: GitHubUserId,
      type: Schema.String,
      login: Schema.NonEmptyString,
    }),
    performed_via_github_app: Schema.Unknown.pipe(
      Schema.NullOr,
      Schema.optional,
    ),
  }),
  sender: Schema.Struct({
    id: GitHubUserId,
    type: Schema.String,
    login: Schema.NonEmptyString,
  }),
})

const decodeIssueCommentPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(RawGitHubIssueCommentPayloadSchema),
)

const mapGitHubRoleToPermission = (input: {
  readonly permission: string
  readonly roleName: string | undefined
}): RepositoryPermissionLevel => {
  const role = Str.toLowerCase(input.roleName ?? '')
  return Match.value(role).pipe(
    Match.when('admin', () => 'admin' as const),
    Match.when('maintain', () => 'maintain' as const),
    Match.when('write', () => 'write' as const),
    Match.when('triage', () => 'triage' as const),
    Match.when('read', () => 'read' as const),
    Match.orElse(() =>
      Match.value(Str.toLowerCase(input.permission)).pipe(
        Match.when('admin', () => 'admin' as const),
        Match.when('write', () => 'write' as const),
        Match.when('read', () => 'read' as const),
        Match.orElse(() => 'none' as const),
      ),
    ),
  )
}

/**
 * Effect-native GitHub App implementation of `ForgeAuthorityPort` built on
 * `@distilled.cloud/github` (zero Promise bridges; constant-time webhook
 * HMAC-SHA256 verification via `TimingSafeEqualNode` + live collaborator
 * permission lookup via `GitHubRepos.getCollaboratorPermissionLevel`).
 *
 * @stability unstable
 */
export const GitHubForgePluginLive = Layer.effect(
  ForgeAuthorityPort,
  Effect.gen(function* () {
    const config = yield* GitHubForgeConfig
    const services =
      yield* Effect.context<
        Effect.Services<
          ReturnType<typeof GitHubRepos.getCollaboratorPermissionLevel>
        >
      >()

    const timingSafeLayer = TimingSafeEqualNode.layer
    const timingServices = yield* Layer.build(timingSafeLayer)

    const service: ForgeAuthorityPortShape = {
      verifyWebhookSignature: ({ rawBody, signatureHeader }) =>
        GitHubWebhooks.verifySignature({
          payload: rawBody,
          signature: signatureHeader,
          secret: config.webhookSecret,
        }).pipe(
          Effect.provide(timingServices),
          Effect.mapError(() =>
            ForgeWebhookError.make({ reason: 'invalid_signature' }),
          ),
          withObservedSpan('GitHubForge.verifyWebhookSignature'),
        ),

      parseIssueCommentWebhook: ({ deliveryGuid, rawBody }) =>
        Effect.gen(function* () {
          if (Str.trim(deliveryGuid) === '') {
            return yield* ForgeWebhookError.make({ reason: 'invalid_payload' })
          }
          const decodedOpt = decodeIssueCommentPayload(rawBody)
          if (Option.isNone(decodedOpt)) {
            return yield* ForgeWebhookError.make({ reason: 'invalid_payload' })
          }
          const payload = decodedOpt.value
          if (payload.action !== 'created') {
            return yield* ForgeWebhookError.make({
              reason: 'unsupported_action',
            })
          }
          if (
            payload.issue.pull_request === undefined ||
            payload.issue.pull_request === null
          ) {
            return yield* ForgeWebhookError.make({
              reason: 'not_a_pull_request',
            })
          }
          if (
            payload.sender.type !== 'User' ||
            payload.comment.user.type !== 'User'
          ) {
            return yield* ForgeWebhookError.make({
              reason: 'non_human_sender',
            })
          }
          if (payload.sender.id !== payload.comment.user.id) {
            return yield* ForgeWebhookError.make({
              reason: 'sender_comment_mismatch',
            })
          }
          if (
            payload.comment.performed_via_github_app !== undefined &&
            payload.comment.performed_via_github_app !== null
          ) {
            return yield* ForgeWebhookError.make({
              reason: 'performed_via_github_app',
            })
          }

          const verified: VerifiedIssueCommentEvent = {
            deliveryGuid,
            commentId: payload.comment.id,
            installationId: InstallationId.make(
              String(payload.installation.id),
            ),
            repositoryNodeId: payload.repository.node_id,
            repositoryOwner: payload.repository.owner.login,
            repositoryName: payload.repository.name,
            pullRequestNumber: payload.issue.number,
            senderGitHubUserId: payload.sender.id,
            senderLogin: payload.sender.login,
          }
          return verified
        }).pipe(withObservedSpan('GitHubForge.parseIssueCommentWebhook')),

      fetchLiveRepoPermission: ({ owner, repo, username }) =>
        Effect.zipWith(
          GitHubRepos.getCollaboratorPermissionLevel({
            owner,
            repo,
            username,
          }).pipe(Effect.provide(services)),
          Clock.currentTimeMillis,
          (response, verifiedAtMs) => ({
            permission: mapGitHubRoleToPermission({
              permission: response.permission,
              roleName: response.role_name,
            }),
            verifiedAtMs,
          }),
        ).pipe(
          Effect.mapError((err) =>
            ForgeApiError.make({
              operation: 'GitHubForge.fetchLiveRepoPermission',
              reason: err._tag,
            }),
          ),
          withObservedSpan('GitHubForge.fetchLiveRepoPermission'),
        ),
    }

    return ForgeAuthorityPort.of(service)
  }),
)
