import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  GitHubUserId,
  InstallationId,
  PullRequestNumber,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import type { RepoPermissionCheckResult } from './AuthorityStore.ts'

export class ForgeWebhookError extends Schema.TaggedError<
  ForgeWebhookError,
  { readonly brand: unique symbol }
>()('ForgeWebhookError', {
  reason: Schema.Literals([
    'invalid_signature',
    'invalid_payload',
    'unsupported_action',
    'non_human_sender',
    'sender_comment_mismatch',
    'performed_via_github_app',
    'not_a_pull_request',
  ]),
}) {}

export class ForgeApiError extends Schema.TaggedError<
  ForgeApiError,
  { readonly brand: unique symbol }
>()('ForgeApiError', {
  operation: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
}) {}

export const VerifiedIssueCommentEvent = Schema.Struct({
  deliveryGuid: Schema.NonEmptyString,
  commentId: Schema.Int.check(Schema.isGreaterThan(0)),
  installationId: InstallationId,
  repositoryNodeId: RepositoryNodeId,
  repositoryOwner: Schema.NonEmptyString,
  repositoryName: Schema.NonEmptyString,
  pullRequestNumber: PullRequestNumber,
  senderGitHubUserId: GitHubUserId,
  senderLogin: Schema.NonEmptyString,
})
export type VerifiedIssueCommentEvent = typeof VerifiedIssueCommentEvent.Type

export interface ForgeAuthorityPortShape {
  /** Constant-time `X-Hub-Signature-256` verification over raw request bytes. */
  readonly verifyWebhookSignature: (input: {
    readonly rawBody: string
    readonly signatureHeader: string | undefined
  }) => Effect.Effect<void, ForgeWebhookError>

  /**
   * Verifies `X-Hub-Signature-256` in constant time, then decodes and enforces
   * S-04 invariants on an `issue_comment` webhook:
   * - valid HMAC-SHA256 signature over raw request bytes
   * - `action === 'created'`
   * - `sender.type === 'User'`
   * - `sender.id === comment.user.id`
   * - absent `performed_via_github_app`
   * - targets a pull request (`issue.pull_request` object present)
   */
  readonly verifyAndParseIssueCommentWebhook: (input: {
    readonly deliveryGuid: string
    readonly rawBody: string
    readonly signatureHeader: string | undefined
  }) => Effect.Effect<VerifiedIssueCommentEvent, ForgeWebhookError>

  /**
   * Fetches the live repository permission level for a GitHub collaborator
   * using a per-installation token, verifies `response.user.id` matches
   * `expectedGitHubUserId`, and stamps `verifiedAtMs` BEFORE the outbound call
   * so staleness is conservatively measured against the `<= 30s` bound.
   */
  readonly fetchLiveRepoPermission: (input: {
    readonly installationId: InstallationId
    readonly owner: string
    readonly repo: string
    readonly username: string
    readonly expectedGitHubUserId: GitHubUserId
  }) => Effect.Effect<RepoPermissionCheckResult, ForgeApiError>
}

export class ForgeAuthorityPort extends Context.Service<
  ForgeAuthorityPort,
  ForgeAuthorityPortShape
>()('@patchplane/core/ports/ForgeAuthorityPort') {}
