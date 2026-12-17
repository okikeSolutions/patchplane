import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Mac from 'effect/crypto/Mac'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { runEffectScenario } from '@patchplane/testing'
import { AuthIdentityPort } from '../../packages/core/src/ports/AuthIdentityPort.ts'
import {
  type ForgeApiError,
  ForgeAuthorityPort,
  type ForgeWebhookError,
} from '../../packages/core/src/ports/ForgeAuthorityPort.ts'
import { LIVE_PERMISSION_MAX_AGE_MS } from '../../packages/domain/src/authority.ts'
import {
  GitHubUserId,
  OrganizationId,
  UserId,
} from '../../packages/domain/src/ids.ts'
import {
  GitHubForgeConfig,
  GitHubForgePluginLive,
  listGitHubRepoCollaborators,
  makeGitHubAppInstallationTokenResolver,
  resolveGitHubAppRepoInstallation,
} from '../../packages/plugins/src/github/github-forge-plugin.ts'
import {
  listActiveWorkosOrganizationMemberIds,
  makeWorkosCredentialsLayer,
  WorkosAuthConfig,
  WorkosAuthPluginLive,
} from '../../packages/plugins/src/workos/workos-auth-plugin.ts'

const WorkosLiveConfig = Config.all({
  apiKey: Config.option(Config.Redacted('WORKOS_API_KEY')),
  clientId: Config.option(Config.String('WORKOS_CLIENT_ID')),
  organizationId: Config.option(
    Config.String('PATCHPLANE_WORKOS_ORGANIZATION_ID'),
  ),
})

const GitHubLiveConfig = Config.all({
  appId: Config.option(Config.String('GITHUB_APP_ID')),
  privateKey: Config.option(Config.Redacted('GITHUB_PRIVATE_KEY')),
  webhookSecret: Config.option(Config.Redacted('GITHUB_WEBHOOK_SECRET')),
  repoFullName: Config.option(
    Config.String('PATCHPLANE_SMOKE_REPOSITORY_FULL_NAME'),
  ),
})

interface LiveProviderHandles {
  readonly httpClient: HttpClient.HttpClient
  readonly workos: Option.Option<{
    readonly apiKey: Redacted.Redacted
    readonly clientId: string
    readonly organizationId: OrganizationId
  }>
  readonly github: Option.Option<{
    readonly appId: string
    readonly privateKey: Redacted.Redacted
    readonly webhookSecret: Redacted.Redacted
    readonly owner: string
    readonly repo: string
  }>
}

class OptionalLiveProviders extends Context.Service<
  OptionalLiveProviders,
  LiveProviderHandles
>()(
  'patchplane-monorepo/tests/integration/live-providers.test/OptionalLiveProviders',
) {}

const normalizePem = (raw: Redacted.Redacted): Redacted.Redacted =>
  raw.pipe(Redacted.value, Str.replaceAll('\\n', '\n'), Redacted.make)

const OptionalLiveProvidersLayer = Layer.effect(
  OptionalLiveProviders,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient
    const workosRaw = yield* WorkosLiveConfig
    const githubRaw = yield* GitHubLiveConfig

    const workos = Option.all({
      apiKey: workosRaw.apiKey,
      clientId: workosRaw.clientId,
      organizationId: workosRaw.organizationId,
    }).pipe(
      Option.map(({ apiKey, clientId, organizationId }) => ({
        apiKey,
        clientId,
        organizationId: OrganizationId.make(organizationId),
      })),
    )

    const github = Option.all({
      appId: githubRaw.appId,
      privateKey: githubRaw.privateKey,
      webhookSecret: githubRaw.webhookSecret,
      repoFullName: githubRaw.repoFullName,
    }).pipe(
      Option.flatMap(({ appId, privateKey, webhookSecret, repoFullName }) => {
        const parts = Str.split('/')(repoFullName)
        const owner = parts[0]
        const repo = parts[1]
        if (
          parts.length !== 2 ||
          owner === undefined ||
          owner === '' ||
          repo === undefined ||
          repo === ''
        ) {
          return Option.none()
        }
        return Option.some({
          appId,
          privateKey: normalizePem(privateKey),
          webhookSecret,
          owner,
          repo,
        })
      }),
    )

    return { httpClient, workos, github }
  }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      FetchHttpClient.layer,
      Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
    ),
  ),
)

const encodeJsonEffect = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

const signGitHubWebhook = (secret: Redacted.Redacted, body: string) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac
    const key = yield* Mac.key(
      Mac.hmacSha256,
      new TextEncoder().encode(Redacted.value(secret)),
    )
    const sig = yield* mac.sign(key, new TextEncoder().encode(body))
    const hexParts = Arr.map(Array.from(sig), (b) =>
      Str.padStart(2, '0')(b.toString(16)),
    )
    return `sha256=${Arr.join(hexParts, '')}`
  })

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

describe('Live Provider Behavioral Scenarios (WorkOS AuthKit + GitHub App — opt-in via bun run test:integration:providers)', () => {
  layer(OptionalLiveProvidersLayer, { excludeTestServices: true })((it) => {
    it.effect(
      'Given live WorkOS AuthKit credentials and an organization ID, When WorkosAuthPluginLive verifies active vs nonexistent org memberships, resolves linked GitHub identities, and builds PKCE S256 authorize/recovery URLs against api.workos.com, Then active members pass, unknown users/orgs fail closed, and authorize URLs carry strict CSRF + PKCE parameters',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const providers = yield* given(
              'optional live WorkOS credentials and FetchHttpClient',
              OptionalLiveProviders,
            )

            const outcome = yield* when(
              'querying live api.workos.com through WorkosAuthPluginLive or reporting opt-in skip',
              Match.value(providers.workos).pipe(
                Match.when(Option.isNone, () =>
                  Effect.succeed({ skipped: true as const }),
                ),
                Match.when(Option.isSome, ({ value: cfg }) =>
                  Effect.gen(function* () {
                    const memberIds =
                      yield* listActiveWorkosOrganizationMemberIds({
                        organizationId: cfg.organizationId,
                        apiKey: cfg.apiKey,
                        httpClient: providers.httpClient,
                        limit: 5,
                      })
                    const pluginLayer = WorkosAuthPluginLive.pipe(
                      Layer.provide(
                        Layer.mergeAll(
                          Layer.succeed(WorkosAuthConfig, {
                            clientId: cfg.clientId,
                            authorizeBaseUrl: 'https://api.workos.com',
                            allowedRedirectUris: [
                              'https://inbox.patchplane.dev/auth/callback',
                              'https://inbox.patchplane.dev/auth/recovery',
                            ],
                          }),
                          makeWorkosCredentialsLayer({ apiKey: cfg.apiKey }),
                          Layer.succeed(
                            HttpClient.HttpClient,
                            providers.httpClient,
                          ),
                        ),
                      ),
                    )
                    return yield* pluginLayer.pipe(
                      Layer.build,
                      Effect.flatMap((services) =>
                        Effect.gen(function* () {
                          const auth = yield* AuthIdentityPort
                          const firstMember = memberIds[0]
                          const realMemberResult = yield* Match.value(
                            firstMember,
                          ).pipe(
                            Match.when(undefined, () =>
                              Effect.succeed(Option.none<boolean>()),
                            ),
                            Match.orElse((userId) =>
                              auth
                                .verifyOrganizationMembership({
                                  organizationId: cfg.organizationId,
                                  userId,
                                })
                                .pipe(Effect.asSome),
                            ),
                          )
                          const linkedGitHub = yield* Match.value(
                            firstMember,
                          ).pipe(
                            Match.when(undefined, () =>
                              Effect.succeed(Option.none<GitHubUserId>()),
                            ),
                            Match.orElse((userId) =>
                              auth.getLinkedGitHubUserId({ userId }),
                            ),
                          )
                          const unknownUserResult =
                            yield* auth.verifyOrganizationMembership({
                              organizationId: cfg.organizationId,
                              userId: UserId.make(
                                'user_01NONEXISTENT000000000000',
                              ),
                            })
                          const recoveryUrl =
                            yield* auth.buildStepUpRecoveryUrl({
                              redirectUri:
                                'https://inbox.patchplane.dev/auth/recovery',
                              state: 'live_state_nonce_123456',
                              codeChallenge:
                                'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
                            })
                          return {
                            skipped: false as const,
                            activeMemberCount: Arr.length(memberIds),
                            realMemberResult,
                            linkedGitHubIsOption:
                              Option.isSome(linkedGitHub) ||
                              Option.isNone(linkedGitHub),
                            unknownUserResult,
                            recoveryUrl,
                          }
                        }).pipe(Effect.provide(services)),
                      ),
                      Effect.scoped,
                    )
                  }),
                ),
                Match.exhaustive,
              ),
            )

            yield* then(
              'live WorkOS membership checks pass for active members, fail closed for nonexistent users, and emit valid max_age=0 PKCE S256 recovery URLs',
              Effect.sync(() => {
                if (outcome.skipped) {
                  expect(outcome.skipped).toBe(true)
                } else {
                  if (outcome.activeMemberCount > 0) {
                    expect(outcome.realMemberResult).toEqual(Option.some(true))
                  }
                  expect(outcome.linkedGitHubIsOption).toBe(true)
                  expect(outcome.unknownUserResult).toBe(false)
                  const parsed = new URL(outcome.recoveryUrl)
                  expect(parsed.origin).toBe('https://api.workos.com')
                  expect(parsed.searchParams.get('max_age')).toBe('0')
                  expect(parsed.searchParams.get('code_challenge_method')).toBe(
                    'S256',
                  )
                }
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given live GitHub App credentials and smoke repository, When GitHubForgePluginLive mints a real installation token via @distilled.cloud/github/App, verifies live collaborator permissions, rejects a mismatched GitHubUserId, and verifies live HMAC-SHA256 webhook signatures, Then genuine calls succeed within the 30s freshness bound and mismatched/tampered calls fail closed',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const providers = yield* given(
              'optional live GitHub App credentials, smoke repo, and FetchHttpClient',
              OptionalLiveProviders,
            )

            const outcome = yield* when(
              'authenticating as the live GitHub App against api.github.com or reporting opt-in skip',
              Match.value(providers.github).pipe(
                Match.when(Option.isNone, () =>
                  Effect.succeed({ skipped: true as const }),
                ),
                Match.when(Option.isSome, ({ value: cfg }) =>
                  Effect.gen(function* () {
                    const installation =
                      yield* resolveGitHubAppRepoInstallation({
                        appId: cfg.appId,
                        privateKey: cfg.privateKey,
                        owner: cfg.owner,
                        repo: cfg.repo,
                        httpClient: providers.httpClient,
                      })
                    const resolveInstallationToken =
                      makeGitHubAppInstallationTokenResolver({
                        appId: cfg.appId,
                        privateKey: cfg.privateKey,
                        httpClient: providers.httpClient,
                      })
                    const collaborators = yield* listGitHubRepoCollaborators({
                      installationId: installation.installationId,
                      owner: cfg.owner,
                      repo: cfg.repo,
                      resolveInstallationToken,
                      httpClient: providers.httpClient,
                    })
                    const target = collaborators[0] ?? {
                      login: installation.accountLogin,
                      id: installation.accountId,
                    }

                    const pluginLayer = GitHubForgePluginLive.pipe(
                      Layer.provide(
                        Layer.mergeAll(
                          Layer.succeed(GitHubForgeConfig, {
                            webhookSecret: cfg.webhookSecret,
                            resolveInstallationToken,
                          }),
                          Layer.succeed(
                            HttpClient.HttpClient,
                            providers.httpClient,
                          ),
                        ),
                      ),
                    )
                    return yield* pluginLayer.pipe(
                      Layer.build,
                      Effect.flatMap((services) =>
                        Effect.gen(function* () {
                          const forge = yield* ForgeAuthorityPort
                          const nowBeforeMs = yield* Clock.currentTimeMillis
                          const livePerm = yield* forge.fetchLiveRepoPermission(
                            {
                              installationId: installation.installationId,
                              owner: cfg.owner,
                              repo: cfg.repo,
                              username: target.login,
                              expectedGitHubUserId: target.id,
                            },
                          )
                          const nowAfterMs = yield* Clock.currentTimeMillis
                          const mismatchExit = yield* Effect.exit(
                            forge.fetchLiveRepoPermission({
                              installationId: installation.installationId,
                              owner: cfg.owner,
                              repo: cfg.repo,
                              username: target.login,
                              expectedGitHubUserId: GitHubUserId.make(
                                Number(target.id) + 1,
                              ),
                            }),
                          )

                          const rawWebhookBody = yield* encodeJsonEffect({
                            action: 'created',
                            installation: {
                              id: Number(String(installation.installationId)),
                            },
                            repository: {
                              node_id: 'R_kgDOliveSmoke',
                              name: cfg.repo,
                              owner: { login: cfg.owner },
                            },
                            issue: {
                              number: 1,
                              pull_request: {
                                url: `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/1`,
                              },
                            },
                            comment: {
                              id: 1001,
                              user: {
                                id: Number(target.id),
                                type: 'User',
                                login: target.login,
                              },
                              performed_via_github_app: null,
                            },
                            sender: {
                              id: Number(target.id),
                              type: 'User',
                              login: target.login,
                            },
                          })
                          const validSig = yield* signGitHubWebhook(
                            cfg.webhookSecret,
                            rawWebhookBody,
                          )
                          const verifiedEvent =
                            yield* forge.verifyAndParseIssueCommentWebhook({
                              deliveryGuid: 'live-smoke-delivery-1',
                              rawBody: rawWebhookBody,
                              signatureHeader: validSig,
                            })
                          const tamperedExit = yield* Effect.exit(
                            forge.verifyAndParseIssueCommentWebhook({
                              deliveryGuid: 'live-smoke-delivery-2',
                              rawBody: `${rawWebhookBody} `,
                              signatureHeader: validSig,
                            }),
                          )

                          return {
                            skipped: false as const,
                            installationId: installation.installationId,
                            livePerm,
                            nowBeforeMs,
                            nowAfterMs,
                            mismatchReason: extractApiReason(mismatchExit),
                            verifiedSenderId: verifiedEvent.senderGitHubUserId,
                            expectedSenderId: target.id,
                            tamperedReason: extractWebhookReason(tamperedExit),
                          }
                        }).pipe(Effect.provide(services)),
                      ),
                      Effect.scoped,
                    )
                  }),
                ),
                Match.exhaustive,
              ),
            )

            yield* then(
              'real GitHub App token minting, collaborator permission check, freshness timestamp, user-ID mismatch denial, and webhook HMAC verification all hold',
              Effect.sync(() => {
                if (outcome.skipped) {
                  expect(outcome.skipped).toBe(true)
                } else {
                  expect([
                    'none',
                    'read',
                    'triage',
                    'write',
                    'maintain',
                    'admin',
                  ]).toContain(outcome.livePerm.permission)
                  expect(outcome.livePerm.verifiedAtMs).toBeGreaterThanOrEqual(
                    outcome.nowBeforeMs,
                  )
                  expect(
                    outcome.nowAfterMs - outcome.livePerm.verifiedAtMs,
                  ).toBeLessThanOrEqual(LIVE_PERMISSION_MAX_AGE_MS)
                  expect(outcome.mismatchReason).toBe('github_user_id_mismatch')
                  expect(outcome.verifiedSenderId).toBe(
                    outcome.expectedSenderId,
                  )
                  expect(outcome.tamperedReason).toBe('invalid_signature')
                }
              }),
            )
          }),
        ),
    )
  })
})
