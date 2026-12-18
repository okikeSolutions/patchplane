import { TimingSafeEqual } from '@distilled.cloud/core/timing-safe-equal'
import * as TimingSafeEqualNode from '@distilled.cloud/core/timing-safe-equal-node'
import * as GitHubApp from '@distilled.cloud/github/App'
import * as GitHubApps from '@distilled.cloud/github/apps'
import * as GitHubCredentials from '@distilled.cloud/github/Credentials'
import * as GitHubRepos from '@distilled.cloud/github/repos'
import * as GitHubWebhooks from '@distilled.cloud/github/Webhooks'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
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
  readonly apiBaseUrl?: string
  readonly userAgent?: string
  /**
   * Resolves a fresh short-lived GitHub App installation token for the target
   * `installationId` (ADR 0011 / S-04 multi-tenant isolation).
   */
  readonly resolveInstallationToken: (
    installationId: InstallationId,
  ) => Effect.Effect<Redacted.Redacted, ForgeApiError>
}

export class GitHubForgeConfig extends Context.Service<
  GitHubForgeConfig,
  GitHubForgeConfigShape
>()('@patchplane/plugins/github/github-forge-plugin/GitHubForgeConfig') {}

export const makeStaticInstallationTokenResolver =
  (
    token: Redacted.Redacted,
  ): GitHubForgeConfigShape['resolveInstallationToken'] =>
  () =>
    Effect.succeed(token)

/**
 * Real per-installation GitHub App token minter built on `@distilled.cloud/github/App`
 * (zero Promise bridges; WebCrypto RS256 JWT signing works identically on Node,
 * Bun, and Cloudflare Workers for both PKCS#1 and PKCS#8 GitHub App PEMs).
 *
 * @stability unstable
 */
export const makeGitHubAppInstallationTokenResolver =
  (input: {
    readonly appId: string | number
    readonly privateKey: Redacted.Redacted
    readonly httpClient: HttpClient.HttpClient
    readonly apiBaseUrl?: string
    readonly userAgent?: string
  }): GitHubForgeConfigShape['resolveInstallationToken'] =>
  (installationId) =>
    Effect.gen(function* () {
      const jwt = yield* GitHubApp.appJwt({
        appId: input.appId,
        privateKey: input.privateKey,
      })
      const jwtContext = Context.make(
        GitHubCredentials.Credentials,
        Effect.succeed({
          token: jwt,
          apiBaseUrl:
            input.apiBaseUrl ?? GitHubCredentials.DEFAULT_API_BASE_URL,
          userAgent: input.userAgent ?? GitHubCredentials.DEFAULT_USER_AGENT,
        }),
      ).pipe(Context.add(HttpClient.HttpClient, input.httpClient))
      const minted = yield* GitHubApps.createInstallationAccessToken({
        installation_id: Number(String(installationId)),
      }).pipe(Effect.provide(jwtContext))
      return Match.value(minted.token).pipe(
        Match.when(Redacted.isRedacted, (token) => token),
        Match.orElse((token) => Redacted.make(String(token))),
      )
    }).pipe(
      Effect.mapError((err) =>
        ForgeApiError.make({
          operation: 'GitHubForge.resolveInstallationToken',
          reason: err._tag,
        }),
      ),
      withObservedSpan('GitHubForge.resolveInstallationToken'),
    )

/**
 * Resolves the GitHub App installation record (`InstallationId` + owner login/id)
 * for a repository using a live RS256 App JWT (`@distilled.cloud/github/App`).
 *
 * @stability unstable
 */
export const resolveGitHubAppRepoInstallation = (input: {
  readonly appId: string | number
  readonly privateKey: Redacted.Redacted
  readonly owner: string
  readonly repo: string
  readonly httpClient: HttpClient.HttpClient
  readonly apiBaseUrl?: string
  readonly userAgent?: string
}): Effect.Effect<
  {
    readonly installationId: InstallationId
    readonly accountLogin: string
    readonly accountId: GitHubUserId
  },
  ForgeApiError
> =>
  Effect.gen(function* () {
    const jwt = yield* GitHubApp.appJwt({
      appId: input.appId,
      privateKey: input.privateKey,
    })
    const jwtContext = Context.make(
      GitHubCredentials.Credentials,
      Effect.succeed({
        token: jwt,
        apiBaseUrl: input.apiBaseUrl ?? GitHubCredentials.DEFAULT_API_BASE_URL,
        userAgent: input.userAgent ?? GitHubCredentials.DEFAULT_USER_AGENT,
      }),
    ).pipe(Context.add(HttpClient.HttpClient, input.httpClient))
    const installation = yield* GitHubApps.getRepoInstallation({
      owner: input.owner,
      repo: input.repo,
    }).pipe(Effect.provide(jwtContext))
    const account = installation.account
    if (
      account === null ||
      account === undefined ||
      !('login' in account) ||
      typeof account.login !== 'string' ||
      typeof account.id !== 'number'
    ) {
      return yield* ForgeApiError.make({
        operation: 'GitHubForge.resolveRepoInstallation',
        reason: 'missing_installation_account',
      })
    }
    return {
      installationId: InstallationId.make(String(installation.id)),
      accountLogin: account.login,
      accountId: GitHubUserId.make(account.id),
    }
  }).pipe(
    Effect.mapError((err) =>
      ForgeApiError.make({
        operation: 'GitHubForge.resolveRepoInstallation',
        reason: err._tag,
      }),
    ),
    withObservedSpan('GitHubForge.resolveRepoInstallation'),
  )

/**
 * Lists repository collaborators using a resolved installation token (used by
 * live integration verification and collaborator sync).
 *
 * @stability unstable
 */
export const listGitHubRepoCollaborators = (input: {
  readonly installationId: InstallationId
  readonly owner: string
  readonly repo: string
  readonly resolveInstallationToken: GitHubForgeConfigShape['resolveInstallationToken']
  readonly httpClient: HttpClient.HttpClient
  readonly apiBaseUrl?: string
  readonly userAgent?: string
}): Effect.Effect<
  ReadonlyArray<{
    readonly login: string
    readonly id: GitHubUserId
  }>,
  ForgeApiError
> =>
  Effect.gen(function* () {
    const token = yield* input.resolveInstallationToken(input.installationId)
    const callContext = Context.make(
      GitHubCredentials.Credentials,
      Effect.succeed({
        token,
        apiBaseUrl: input.apiBaseUrl ?? GitHubCredentials.DEFAULT_API_BASE_URL,
        userAgent: input.userAgent ?? GitHubCredentials.DEFAULT_USER_AGENT,
      }),
    ).pipe(Context.add(HttpClient.HttpClient, input.httpClient))
    const collaborators = yield* GitHubRepos.listCollaborators({
      owner: input.owner,
      repo: input.repo,
      per_page: 10,
    }).pipe(
      Effect.provide(callContext),
      Effect.mapError((err) =>
        ForgeApiError.make({
          operation: 'GitHubForge.listRepoCollaborators',
          reason: err._tag,
        }),
      ),
    )
    const result: Array<{ readonly login: string; readonly id: GitHubUserId }> =
      []
    for (const c of collaborators) {
      if (typeof c.login === 'string' && typeof c.id === 'number') {
        result.push({
          login: c.login,
          id: GitHubUserId.make(c.id),
        })
      }
    }
    return result
  }).pipe(withObservedSpan('GitHubForge.listRepoCollaborators'))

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
    pull_request: Schema.Struct({
      url: Schema.NonEmptyString,
    }).pipe(Schema.NullOr, Schema.optional),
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

/**
 * Fail-closed GitHub permission mapping: `permission` is the authoritative
 * ceiling (`none < read < write < admin`). `role_name` may only refine
 * `'write'` to `'maintain'` or `'read'` to `'triage'` (or downgrade to `'none'`),
 * and can never escalate above `permission`.
 */
const mapGitHubRoleToPermission = (input: {
  readonly permission: string
  readonly roleName: string | undefined
}): RepositoryPermissionLevel => {
  const perm = Str.toLowerCase(input.permission)
  const role = Str.toLowerCase(input.roleName ?? '')
  if (role === 'none') {
    return 'none'
  }
  return Match.value(perm).pipe(
    Match.when('admin', () => 'admin' as const),
    Match.when('write', () =>
      Match.value(role).pipe(
        Match.when('maintain', () => 'maintain' as const),
        Match.orElse(() => 'write' as const),
      ),
    ),
    Match.when('read', () =>
      Match.value(role).pipe(
        Match.when('triage', () => 'triage' as const),
        Match.orElse(() => 'read' as const),
      ),
    ),
    Match.orElse(() => 'none' as const),
  )
}

/**
 * Effect-native GitHub App webhook & live repository permission plugin built on
 * `@distilled.cloud/github` (zero Promise bridges).
 *
 * - Constant-time `X-Hub-Signature-256` verification via injected `TimingSafeEqual`
 * - Enforces S-04 hostile webhook rejection before returning a verified event
 * - Resolves per-installation tokens, checks `response.user.id === expectedGitHubUserId`,
 *   and stamps `verifiedAtMs` BEFORE the outbound API call
 * - Preserves caller request spans, loggers, and clocks by providing only a
 *   minimal vendor `Context`
 *
 * @stability unstable
 */
export const GitHubForgePluginBaseLayer = Layer.effect(
  ForgeAuthorityPort,
  Effect.gen(function* () {
    const config = yield* GitHubForgeConfig
    const httpClient = yield* HttpClient.HttpClient
    const timingSafeEqual = yield* TimingSafeEqual

    const verifyWebhookSignature: ForgeAuthorityPortShape['verifyWebhookSignature'] =
      ({ rawBody, signatureHeader }) =>
        Effect.gen(function* () {
          if (signatureHeader === undefined || signatureHeader === '') {
            return yield* ForgeWebhookError.make({
              reason: 'invalid_signature',
            })
          }
          return yield* GitHubWebhooks.verifySignature({
            payload: rawBody,
            secret: config.webhookSecret,
            signature: signatureHeader,
          }).pipe(
            Effect.provideService(TimingSafeEqual, timingSafeEqual),
            Effect.mapError(() =>
              ForgeWebhookError.make({ reason: 'invalid_signature' }),
            ),
          )
        }).pipe(withObservedSpan('GitHubForge.verifyWebhookSignature'))

    const service: ForgeAuthorityPortShape = {
      verifyWebhookSignature,

      verifyAndParseIssueCommentWebhook: ({
        deliveryGuid,
        rawBody,
        signatureHeader,
      }) =>
        Effect.gen(function* () {
          yield* verifyWebhookSignature({ rawBody, signatureHeader })
          const trimmedDeliveryGuid = yield* Effect.succeed(
            Str.trim(deliveryGuid),
          ).pipe(
            Effect.filterOrFail(
              (guid) => guid !== '',
              () => ForgeWebhookError.make({ reason: 'invalid_payload' }),
            ),
          )
          const payload = yield* Effect.fromOption(
            decodeIssueCommentPayload(rawBody),
          ).pipe(
            Effect.mapError(() =>
              ForgeWebhookError.make({ reason: 'invalid_payload' }),
            ),
          )
          const webhookRejection = Match.value({
            unsupportedAction: payload.action !== 'created',
            notPr:
              payload.issue.pull_request === undefined ||
              payload.issue.pull_request === null,
            nonHuman:
              payload.sender.type !== 'User' ||
              payload.comment.user.type !== 'User',
            senderMismatch: payload.sender.id !== payload.comment.user.id,
            viaApp:
              payload.comment.performed_via_github_app !== undefined &&
              payload.comment.performed_via_github_app !== null,
          }).pipe(
            Match.when(
              { unsupportedAction: true },
              () => 'unsupported_action' as const,
            ),
            Match.when({ notPr: true }, () => 'not_a_pull_request' as const),
            Match.when({ nonHuman: true }, () => 'non_human_sender' as const),
            Match.when(
              { senderMismatch: true },
              () => 'sender_comment_mismatch' as const,
            ),
            Match.when(
              { viaApp: true },
              () => 'performed_via_github_app' as const,
            ),
            Match.orElse(() => undefined),
          )
          if (webhookRejection !== undefined) {
            return yield* ForgeWebhookError.make({
              reason: webhookRejection,
            })
          }
          const verified: VerifiedIssueCommentEvent = {
            deliveryGuid: trimmedDeliveryGuid,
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
        }).pipe(
          withObservedSpan('GitHubForge.verifyAndParseIssueCommentWebhook'),
        ),

      fetchLiveRepoPermission: ({
        installationId,
        owner,
        repo,
        username,
        expectedGitHubUserId,
      }) =>
        Effect.gen(function* () {
          // Stamp freshness BEFORE the outbound call so staleness conservatively
          // includes network & retry latency against the <= 30s S-04 bound.
          const verifiedAtMs = yield* Clock.currentTimeMillis
          const token = yield* config.resolveInstallationToken(installationId)
          const callContext = Context.make(
            GitHubCredentials.Credentials,
            Effect.succeed({
              token,
              apiBaseUrl:
                config.apiBaseUrl ?? GitHubCredentials.DEFAULT_API_BASE_URL,
              userAgent:
                config.userAgent ?? GitHubCredentials.DEFAULT_USER_AGENT,
            }),
          ).pipe(Context.add(HttpClient.HttpClient, httpClient))

          const response = yield* GitHubRepos.getCollaboratorPermissionLevel({
            owner,
            repo,
            username,
          }).pipe(
            Effect.provide(callContext),
            Effect.mapError((err) =>
              ForgeApiError.make({
                operation: 'GitHubForge.fetchLiveRepoPermission',
                reason: err._tag,
              }),
            ),
          )

          if (
            response.user === null ||
            response.user === undefined ||
            response.user.id !== Number(expectedGitHubUserId)
          ) {
            return yield* ForgeApiError.make({
              operation: 'GitHubForge.fetchLiveRepoPermission',
              reason: 'github_user_id_mismatch',
            })
          }

          return {
            permission: mapGitHubRoleToPermission({
              permission: response.permission,
              roleName: response.role_name,
            }),
            verifiedAtMs,
          }
        }).pipe(withObservedSpan('GitHubForge.fetchLiveRepoPermission')),
    }

    return service
  }),
)

/**
 * Default live GitHub App plugin wired with constant-time `node:crypto`
 * `TimingSafeEqualNode.layer` (works on Node, Bun, and Cloudflare Workers with
 * `nodejs_compat`).
 *
 * @stability unstable
 */
export const GitHubForgePluginLive = GitHubForgePluginBaseLayer.pipe(
  Layer.provide(TimingSafeEqualNode.layer),
)

/**
 * Loads `GitHubForgeConfig` from the active `effect/ConfigProvider` using
 * `Config.Redacted` for both `GITHUB_WEBHOOK_SECRET` and
 * `GITHUB_APP_PRIVATE_KEY`, wiring per-installation RS256 token minting with
 * the host `HttpClient`.
 *
 * @stability unstable
 */
export const GitHubForgeConfigFromConfig: Layer.Layer<
  GitHubForgeConfig,
  Config.ConfigError,
  HttpClient.HttpClient
> = Layer.effect(
  GitHubForgeConfig,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient
    const raw = yield* Config.all({
      webhookSecret: Config.Redacted('GITHUB_WEBHOOK_SECRET'),
      appId: Config.NonEmptyString('GITHUB_APP_ID'),
      privateKey: Config.Redacted('GITHUB_APP_PRIVATE_KEY'),
      apiBaseUrl: Config.option(Config.NonEmptyString('GITHUB_API_BASE_URL')),
      userAgent: Config.option(Config.NonEmptyString('GITHUB_USER_AGENT')),
    })
    const optionalApiBaseUrl = Option.match(raw.apiBaseUrl, {
      onNone: () => ({}),
      onSome: (apiBaseUrl) => ({ apiBaseUrl }),
    })
    const optionalUserAgent = Option.match(raw.userAgent, {
      onNone: () => ({}),
      onSome: (userAgent) => ({ userAgent }),
    })
    return {
      webhookSecret: raw.webhookSecret,
      ...optionalApiBaseUrl,
      ...optionalUserAgent,
      resolveInstallationToken: makeGitHubAppInstallationTokenResolver({
        appId: raw.appId,
        privateKey: raw.privateKey,
        httpClient,
        ...optionalApiBaseUrl,
        ...optionalUserAgent,
      }),
    }
  }),
)
