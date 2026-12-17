import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  type ForgeApiError,
  ForgeAuthorityPort,
  type ForgeWebhookError,
} from '@patchplane/core/ports/ForgeAuthorityPort'
import {
  GitHubUserId,
  InstallationId,
  PullRequestNumber,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  GitHubForgeConfig,
  GitHubForgePluginLive,
  makeStaticInstallationTokenResolver,
} from './github-forge-plugin.ts'

const encodeJsonEffect = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

class TestHmacError extends Schema.TaggedError<
  TestHmacError,
  { readonly brand: unique symbol }
>()('TestHmacError', {
  operation: Schema.String,
}) {}

const computeHmacSha256Hex = (secret: string, body: string) =>
  Effect.gen(function* () {
    const key = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(secret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign'],
        ),
      catch: () => TestHmacError.make({ operation: 'import_key' }),
    })
    const sigBuf = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)),
      catch: () => TestHmacError.make({ operation: 'sign' }),
    })
    const bytes = new Uint8Array(sigBuf)
    const hexParts = Arr.map(Array.from(bytes), (b) =>
      Str.padStart(2, '0')(b.toString(16)),
    )
    return `sha256=${Arr.join(hexParts, '')}`
  })

const makeFakeGitHubHttpClient = (
  handler: (url: URL) => { readonly status: number; readonly body: unknown },
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const url = new URL(request.url)
        const reply = handler(url)
        const encoded = yield* encodeJsonEffect(reply.body).pipe(Effect.orDie)
        return HttpClientResponse.fromWeb(
          request,
          new Response(encoded, {
            status: reply.status,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }),
    ),
  )

const makeGitHubPluginLayer = (input: {
  readonly webhookSecret: string
  readonly httpHandler: (url: URL) => {
    readonly status: number
    readonly body: unknown
  }
}) =>
  GitHubForgePluginLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(GitHubForgeConfig, {
          webhookSecret: Redacted.make(input.webhookSecret),
          apiBaseUrl: 'https://api.github.test',
          resolveInstallationToken: makeStaticInstallationTokenResolver(
            Redacted.make('ghs_test_not_a_real_token'),
          ),
        }),
        makeFakeGitHubHttpClient(input.httpHandler),
      ),
    ),
  )

const extractWebhookReason = (
  exit: Exit.Exit<unknown, ForgeWebhookError>,
): string | undefined => {
  if (!Exit.isFailure(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success.reason
  }
  return undefined
}

const extractApiReason = (
  exit: Exit.Exit<unknown, ForgeApiError>,
): string | undefined => {
  if (!Exit.isFailure(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success.reason
  }
  return undefined
}

const SafePayloadWord = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{4,24}$/),
)

const buildCommentPayload = (overrides: Record<string, unknown> = {}) =>
  encodeJsonEffect({
    action: 'created',
    installation: { id: 9001 },
    repository: {
      node_id: 'R_kgDO123',
      name: 'patchplane',
      owner: { login: 'okikeSolutions' },
    },
    issue: {
      number: 42,
      pull_request: {
        url: 'https://api.github.com/repos/okikeSolutions/patchplane/pulls/42',
      },
    },
    comment: {
      id: 7001,
      user: { id: 555, type: 'User', login: 'maintainer' },
      performed_via_github_app: null,
    },
    sender: { id: 555, type: 'User', login: 'maintainer' },
    ...overrides,
  })

describe('GitHubForgePluginLive Properties & Scenarios (@distilled.cloud/github)', () => {
  it.effect.prop(
    'accepts genuine HMAC-SHA256 webhook signatures and rejects any tampered payload, missing prefix, or wrong secret',
    {
      secret: SafePayloadWord,
      bodyWord: SafePayloadWord,
    },
    ({ secret, bodyWord }) =>
      makeGitHubPluginLayer({
        webhookSecret: secret,
        httpHandler: () => ({ status: 200, body: {} }),
      }).pipe(
        Layer.build,
        Effect.flatMap((services) =>
          Effect.gen(function* () {
            const forge = yield* ForgeAuthorityPort
            const rawBody = `{"action":"created","nonce":"${bodyWord}"}`
            const goodSig = yield* computeHmacSha256Hex(secret, rawBody)

            yield* forge.verifyWebhookSignature({
              rawBody,
              signatureHeader: goodSig,
            })

            const tamperedExit = yield* Effect.exit(
              forge.verifyWebhookSignature({
                rawBody: `${rawBody} `,
                signatureHeader: goodSig,
              }),
            )
            expect(extractWebhookReason(tamperedExit)).toBe('invalid_signature')

            const noPrefixExit = yield* Effect.exit(
              forge.verifyWebhookSignature({
                rawBody,
                signatureHeader: Str.slice(7)(goodSig),
              }),
            )
            expect(extractWebhookReason(noPrefixExit)).toBe('invalid_signature')

            const missingExit = yield* Effect.exit(
              forge.verifyWebhookSignature({
                rawBody,
                signatureHeader: undefined,
              }),
            )
            expect(extractWebhookReason(missingExit)).toBe('invalid_signature')
          }).pipe(Effect.provide(services)),
        ),
        Effect.scoped,
      ),
    { arbitrary: { runs: 20 } },
  )

  it.effect(
    'Given signed GitHub issue_comment webhooks and live collaborator permission responses, When hostile webhooks and mismatched/escalated collaborator roles are evaluated, Then only genuine human PR created comments pass and permission mapping fails closed without role_name escalation',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const secret = 'whsec_test_secret_12345'
          const pluginLayer = yield* given(
            'a GitHubForgePluginLive wired to a fake GitHub API returning normal, escalated, mismatched-user, and error permission responses',
            Effect.succeed(
              makeGitHubPluginLayer({
                webhookSecret: secret,
                httpHandler: (url) => {
                  if (
                    Str.endsWith('/collaborators/alice/permission')(
                      url.pathname,
                    )
                  ) {
                    return {
                      status: 200,
                      body: {
                        permission: 'write',
                        role_name: 'maintain',
                        user: { id: 555, login: 'alice' },
                      },
                    }
                  }
                  if (
                    Str.endsWith('/collaborators/escalated/permission')(
                      url.pathname,
                    )
                  ) {
                    return {
                      status: 200,
                      body: {
                        permission: 'none',
                        role_name: 'admin',
                        user: { id: 556, login: 'escalated' },
                      },
                    }
                  }
                  if (
                    Str.endsWith('/collaborators/read_claims_write/permission')(
                      url.pathname,
                    )
                  ) {
                    return {
                      status: 200,
                      body: {
                        permission: 'read',
                        role_name: 'write',
                        user: { id: 557, login: 'read_claims_write' },
                      },
                    }
                  }
                  if (
                    Str.endsWith('/collaborators/triage_user/permission')(
                      url.pathname,
                    )
                  ) {
                    return {
                      status: 200,
                      body: {
                        permission: 'read',
                        role_name: 'triage',
                        user: { id: 558, login: 'triage_user' },
                      },
                    }
                  }
                  if (
                    Str.endsWith('/collaborators/wrong_id/permission')(
                      url.pathname,
                    )
                  ) {
                    return {
                      status: 200,
                      body: {
                        permission: 'admin',
                        role_name: 'admin',
                        user: { id: 999999, login: 'wrong_id' },
                      },
                    }
                  }
                  return { status: 403, body: { message: 'forbidden' } }
                },
              }),
            ),
          )

          const outcome = yield* when(
            'verifying signed genuine and hostile webhooks plus live collaborator permissions',
            pluginLayer.pipe(
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const forge = yield* ForgeAuthorityPort
                  const signAndParse = (
                    deliveryGuid: string,
                    rawBody: string,
                  ) =>
                    Effect.gen(function* () {
                      const signatureHeader = yield* computeHmacSha256Hex(
                        secret,
                        rawBody,
                      ).pipe(Effect.orDie)
                      return yield* forge.verifyAndParseIssueCommentWebhook({
                        deliveryGuid,
                        rawBody,
                        signatureHeader,
                      })
                    })

                  const validBody = yield* buildCommentPayload()
                  const valid = yield* signAndParse('  guid-1  ', validBody)
                  const badSigExit = yield* Effect.exit(
                    forge.verifyAndParseIssueCommentWebhook({
                      deliveryGuid: 'guid-bad-sig',
                      rawBody: validBody,
                      signatureHeader: 'sha256=deadbeef',
                    }),
                  )
                  const botBody = yield* buildCommentPayload({
                    sender: { id: 999, type: 'Bot', login: 'evil[bot]' },
                  })
                  const botExit = yield* Effect.exit(
                    signAndParse('guid-bot', botBody),
                  )
                  const mismatchBody = yield* buildCommentPayload({
                    comment: {
                      id: 7002,
                      user: { id: 888, type: 'User', login: 'other' },
                      performed_via_github_app: null,
                    },
                  })
                  const mismatchExit = yield* Effect.exit(
                    signAndParse('guid-mismatch', mismatchBody),
                  )
                  const appBody = yield* buildCommentPayload({
                    comment: {
                      id: 7003,
                      user: { id: 555, type: 'User', login: 'maintainer' },
                      performed_via_github_app: { id: 12, slug: 'bot-app' },
                    },
                  })
                  const appExit = yield* Effect.exit(
                    signAndParse('guid-app', appBody),
                  )
                  const editedBody = yield* buildCommentPayload({
                    action: 'edited',
                  })
                  const editedExit = yield* Effect.exit(
                    signAndParse('guid-edited', editedBody),
                  )
                  const nonPrFalseBody = yield* buildCommentPayload({
                    issue: { number: 42, pull_request: false },
                  })
                  const nonPrFalseExit = yield* Effect.exit(
                    signAndParse('guid-non-pr-bool', nonPrFalseBody),
                  )
                  const nonPrNullBody = yield* buildCommentPayload({
                    issue: { number: 42, pull_request: null },
                  })
                  const nonPrNullExit = yield* Effect.exit(
                    signAndParse('guid-non-pr-null', nonPrNullBody),
                  )
                  const invalidJsonExit = yield* Effect.exit(
                    signAndParse('guid-bad-json', '{not-json'),
                  )

                  const installId = InstallationId.make('9001')
                  const maintainPerm = yield* forge.fetchLiveRepoPermission({
                    installationId: installId,
                    owner: 'okikeSolutions',
                    repo: 'patchplane',
                    username: 'alice',
                    expectedGitHubUserId: GitHubUserId.make(555),
                  })
                  const escalatedPerm = yield* forge.fetchLiveRepoPermission({
                    installationId: installId,
                    owner: 'okikeSolutions',
                    repo: 'patchplane',
                    username: 'escalated',
                    expectedGitHubUserId: GitHubUserId.make(556),
                  })
                  const readClaimsWritePerm =
                    yield* forge.fetchLiveRepoPermission({
                      installationId: installId,
                      owner: 'okikeSolutions',
                      repo: 'patchplane',
                      username: 'read_claims_write',
                      expectedGitHubUserId: GitHubUserId.make(557),
                    })
                  const triagePerm = yield* forge.fetchLiveRepoPermission({
                    installationId: installId,
                    owner: 'okikeSolutions',
                    repo: 'patchplane',
                    username: 'triage_user',
                    expectedGitHubUserId: GitHubUserId.make(558),
                  })
                  const wrongUserIdExit = yield* Effect.exit(
                    forge.fetchLiveRepoPermission({
                      installationId: installId,
                      owner: 'okikeSolutions',
                      repo: 'patchplane',
                      username: 'wrong_id',
                      expectedGitHubUserId: GitHubUserId.make(555),
                    }),
                  )
                  const apiFailExit = yield* Effect.exit(
                    forge.fetchLiveRepoPermission({
                      installationId: installId,
                      owner: 'okikeSolutions',
                      repo: 'patchplane',
                      username: 'boom_user',
                      expectedGitHubUserId: GitHubUserId.make(559),
                    }),
                  )

                  return {
                    valid,
                    badSigReason: extractWebhookReason(badSigExit),
                    botReason: extractWebhookReason(botExit),
                    mismatchReason: extractWebhookReason(mismatchExit),
                    appReason: extractWebhookReason(appExit),
                    editedReason: extractWebhookReason(editedExit),
                    nonPrFalseReason: extractWebhookReason(nonPrFalseExit),
                    nonPrNullReason: extractWebhookReason(nonPrNullExit),
                    invalidJsonReason: extractWebhookReason(invalidJsonExit),
                    maintainPerm,
                    escalatedPerm,
                    readClaimsWritePerm,
                    triagePerm,
                    wrongUserIdReason: extractApiReason(wrongUserIdExit),
                    apiFailReason: extractApiReason(apiFailExit),
                  }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'valid webhook trims deliveryGuid and extracts immutable IDs, all hostile webhooks reject, and permission mapping blocks role_name escalation and user-ID mismatches',
            Effect.sync(() => {
              expect(outcome.valid.deliveryGuid).toBe('guid-1')
              expect(outcome.valid.installationId).toBe(
                InstallationId.make('9001'),
              )
              expect(outcome.valid.repositoryNodeId).toBe(
                RepositoryNodeId.make('R_kgDO123'),
              )
              expect(outcome.valid.pullRequestNumber).toBe(
                PullRequestNumber.make(42),
              )
              expect(outcome.valid.senderGitHubUserId).toBe(
                GitHubUserId.make(555),
              )
              expect(outcome.badSigReason).toBe('invalid_signature')
              expect(outcome.botReason).toBe('non_human_sender')
              expect(outcome.mismatchReason).toBe('sender_comment_mismatch')
              expect(outcome.appReason).toBe('performed_via_github_app')
              expect(outcome.editedReason).toBe('unsupported_action')
              expect(outcome.nonPrFalseReason).toBe('invalid_payload')
              expect(outcome.nonPrNullReason).toBe('not_a_pull_request')
              expect(outcome.invalidJsonReason).toBe('invalid_payload')
              expect(outcome.maintainPerm.permission).toBe('maintain')
              expect(outcome.escalatedPerm.permission).toBe('none')
              expect(outcome.readClaimsWritePerm.permission).toBe('read')
              expect(outcome.triagePerm.permission).toBe('triage')
              expect(outcome.wrongUserIdReason).toBe('github_user_id_mismatch')
              expect(outcome.apiFailReason).toBeDefined()
            }),
          )
        }),
      ),
  )
})
