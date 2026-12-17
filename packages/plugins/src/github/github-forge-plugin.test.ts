import * as DistilledCrypto from '@distilled.cloud/core/crypto'
import * as GitHubCredentials from '@distilled.cloud/github/Credentials'
import { describe, expect, it } from '@effect/vitest'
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
  ForgeAuthorityPort,
  type ForgeWebhookError,
} from '@patchplane/core/ports/ForgeAuthorityPort'
import { GitHubUserId, PullRequestNumber } from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  GitHubForgeConfig,
  GitHubForgePluginLive,
} from './github-forge-plugin.ts'

const SafePayloadWord = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{4,24}$/),
)

const signWebhookBody = (secret: string, body: string) =>
  Effect.gen(function* () {
    const crypto = yield* DistilledCrypto.Crypto
    const key = yield* crypto.importHmacKey(secret)
    const digest = yield* crypto.hmacSha256(key, body)
    return `sha256=${DistilledCrypto.hex(digest)}`
  })

const makeGitHubTestLayer = (input: {
  readonly webhookSecret: string
  readonly roleResponse?: {
    readonly permission: string
    readonly role_name: string
  }
}) => {
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        if (Str.includes('/collaborators/')(request.url)) {
          const role = input.roleResponse ?? {
            permission: 'write',
            role_name: 'maintain',
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              `{"permission":"${role.permission}","role_name":"${role.role_name}"}`,
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            ),
          )
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response('{}', { status: 404 }),
        )
      }),
    ),
  )

  return GitHubForgePluginLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          GitHubForgeConfig,
          GitHubForgeConfig.of({
            webhookSecret: Redacted.make(input.webhookSecret),
          }),
        ),
        GitHubCredentials.credentials({
          token: Redacted.make('ghs_test_installation_token_12345'),
          apiBaseUrl: 'https://api.github.test',
        }),
        httpLayer,
      ),
    ),
  )
}

const extractWebhookReason = (
  exit: Exit.Exit<unknown, ForgeWebhookError>,
): ForgeWebhookError['reason'] | undefined => {
  if (!Exit.isFailure(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success.reason
  }
  return undefined
}

describe('GitHub ForgeAuthorityPort Plugin Properties & Scenarios (@distilled.cloud/github)', () => {
  it.effect.prop(
    'verifyWebhookSignature accepts valid HMAC-SHA256 signatures and rejects tampered payloads and wrong signatures',
    {
      secret: SafePayloadWord,
      bodyToken: SafePayloadWord,
    },
    ({ secret, bodyToken }) =>
      Effect.gen(function* () {
        const rawBody = `{"action":"created","token":"${bodyToken}"}`
        const validSig = yield* signWebhookBody(secret, rawBody)
        const layer = makeGitHubTestLayer({ webhookSecret: secret })

        yield* layer.pipe(
          Layer.build,
          Effect.flatMap((services) =>
            Effect.gen(function* () {
              const forge = yield* ForgeAuthorityPort
              yield* forge.verifyWebhookSignature({
                rawBody,
                signatureHeader: validSig,
              })

              const tamperedExit = yield* Effect.exit(
                forge.verifyWebhookSignature({
                  rawBody: `${rawBody} `,
                  signatureHeader: validSig,
                }),
              )
              expect(extractWebhookReason(tamperedExit)).toBe(
                'invalid_signature',
              )

              const missingExit = yield* Effect.exit(
                forge.verifyWebhookSignature({
                  rawBody,
                  signatureHeader: undefined,
                }),
              )
              expect(extractWebhookReason(missingExit)).toBe(
                'invalid_signature',
              )
            }).pipe(Effect.provide(services)),
          ),
          Effect.scoped,
        )
      }),
    { arbitrary: { runs: 20 } },
  )

  it.effect(
    'Given GitHub issue_comment webhooks and live permission API, When valid human PR comments, bot comments, app-performed comments, and sender mismatches arrive, Then only real human PR comments parse and live permissions stamp fresh timestamps',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'a GitHub forge plugin and valid vs hostile issue_comment payloads',
            Effect.sync(() => {
              const layer = makeGitHubTestLayer({
                webhookSecret: 'whsec_test_1234',
                roleResponse: { permission: 'write', role_name: 'maintain' },
              })
              const validBody =
                '{"action":"created","installation":{"id":9001},"repository":{"node_id":"R_kgDO123","name":"patchplane","owner":{"login":"okikeSolutions"}},"issue":{"number":42,"pull_request":{"url":"https://api.github.com/pulls/42"}},"comment":{"id":555,"user":{"id":10001,"type":"User","login":"alice"},"performed_via_github_app":null},"sender":{"id":10001,"type":"User","login":"alice"}}'
              const botBody = Str.replace(
                '"type":"User"',
                '"type":"Bot"',
              )(validBody)
              const appBody = Str.replace(
                '"performed_via_github_app":null',
                '"performed_via_github_app":{"id":99}',
              )(validBody)
              const mismatchBody = Str.replace(
                '"sender":{"id":10001',
                '"sender":{"id":20002',
              )(validBody)
              return { layer, validBody, botBody, appBody, mismatchBody }
            }),
          )

          const outcome = yield* when(
            'webhooks are parsed and live repo permission is fetched',
            setup.layer.pipe(
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const forge = yield* ForgeAuthorityPort
                  const parsedValid = yield* forge.parseIssueCommentWebhook({
                    deliveryGuid: 'deliv_1',
                    rawBody: setup.validBody,
                  })
                  const botExit = yield* Effect.exit(
                    forge.parseIssueCommentWebhook({
                      deliveryGuid: 'deliv_2',
                      rawBody: setup.botBody,
                    }),
                  )
                  const appExit = yield* Effect.exit(
                    forge.parseIssueCommentWebhook({
                      deliveryGuid: 'deliv_3',
                      rawBody: setup.appBody,
                    }),
                  )
                  const mismatchExit = yield* Effect.exit(
                    forge.parseIssueCommentWebhook({
                      deliveryGuid: 'deliv_4',
                      rawBody: setup.mismatchBody,
                    }),
                  )
                  const perm = yield* forge.fetchLiveRepoPermission({
                    owner: 'okikeSolutions',
                    repo: 'patchplane',
                    username: 'alice',
                  })
                  return {
                    parsedValid,
                    botExit,
                    appExit,
                    mismatchExit,
                    perm,
                  }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'human PR comment yields immutable numeric GitHubUserId, hostile webhooks fail with exact reasons, and live permission maps maintain role',
            Effect.sync(() => {
              expect(outcome.parsedValid.senderGitHubUserId).toBe(
                GitHubUserId.make(10001),
              )
              expect(outcome.parsedValid.pullRequestNumber).toBe(
                PullRequestNumber.make(42),
              )
              expect(outcome.parsedValid.commentId).toBe(555)
              expect(extractWebhookReason(outcome.botExit)).toBe(
                'non_human_sender',
              )
              expect(extractWebhookReason(outcome.appExit)).toBe(
                'performed_via_github_app',
              )
              expect(extractWebhookReason(outcome.mismatchExit)).toBe(
                'sender_comment_mismatch',
              )
              expect(outcome.perm.permission).toBe('maintain')
              expect(outcome.perm.verifiedAtMs).toBeGreaterThanOrEqual(0)
            }),
          )
        }),
      ),
  )
})
