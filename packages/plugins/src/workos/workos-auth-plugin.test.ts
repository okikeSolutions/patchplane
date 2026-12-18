import * as WorkosCredentials from '@distilled.cloud/workos/Credentials'
import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  type AuthIdentityError,
  AuthIdentityPort,
} from '@patchplane/core/ports/AuthIdentityPort'
import { GitHubUserId, OrganizationId, UserId } from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import { WorkosAuthConfig, WorkosAuthPluginLive } from './workos-auth-plugin.ts'

const SafeTokenSegment = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{16,32}$/),
)

const SafePkceChallenge = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{43,64}$/),
)

const encodeJsonEffect = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

const makeFakeWorkosHttpClient = (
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

const makePluginLayer = (
  handler: (url: URL) => { readonly status: number; readonly body: unknown },
) =>
  WorkosAuthPluginLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkosAuthConfig, {
          clientId: 'client_patchplane_v2',
          authorizeBaseUrl: 'https://api.workos.com///',
          allowedRedirectUris: [
            'https://inbox.patchplane.dev/auth/callback',
            'https://inbox.patchplane.dev/auth/recovery',
          ],
        }),
        WorkosCredentials.credentials({
          apiKey: Redacted.make('sk_test_not_a_real_key'),
          apiBaseUrl: 'https://api.workos.test',
        }),
        makeFakeWorkosHttpClient(handler),
      ),
    ),
  )

const extractErrorReason = (
  exit: Exit.Exit<unknown, AuthIdentityError>,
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

describe('WorkosAuthPluginLive Properties & Scenarios (@distilled.cloud/workos)', () => {
  it.effect.prop(
    'builds valid CSRF + PKCE S256 GitHub-linking and max_age=0 recovery authorize URLs and rejects unallowlisted redirects or weak CSRF/PKCE params',
    {
      state: SafeTokenSegment,
      codeChallenge: SafePkceChallenge,
    },
    ({ state, codeChallenge }) =>
      makePluginLayer(() => ({ status: 200, body: { data: [] } })).pipe(
        Layer.build,
        Effect.flatMap((services) =>
          Effect.gen(function* () {
            const auth = yield* AuthIdentityPort
            const linkUrl = yield* auth.buildGitHubLinkAuthorizeUrl({
              redirectUri: 'https://inbox.patchplane.dev/auth/callback',
              state,
              codeChallenge,
            })
            const parsedLink = new URL(linkUrl)
            expect(parsedLink.origin).toBe('https://api.workos.com')
            expect(parsedLink.pathname).toBe('/user_management/authorize')
            expect(parsedLink.searchParams.get('client_id')).toBe(
              'client_patchplane_v2',
            )
            expect(parsedLink.searchParams.get('provider')).toBe('GitHubOAuth')
            expect(parsedLink.searchParams.get('state')).toBe(state)
            expect(parsedLink.searchParams.get('code_challenge')).toBe(
              codeChallenge,
            )
            expect(parsedLink.searchParams.get('code_challenge_method')).toBe(
              'S256',
            )

            const recoveryUrl = yield* auth.buildStepUpRecoveryUrl({
              redirectUri: 'https://inbox.patchplane.dev/auth/recovery',
              state,
              codeChallenge,
            })
            const parsedRecovery = new URL(recoveryUrl)
            expect(parsedRecovery.searchParams.get('max_age')).toBe('0')
            expect(parsedRecovery.searchParams.get('state')).toBe(state)
            expect(parsedRecovery.searchParams.get('code_challenge')).toBe(
              codeChallenge,
            )
            expect(
              parsedRecovery.searchParams.get('code_challenge_method'),
            ).toBe('S256')

            const badRedirectExit = yield* Effect.exit(
              auth.buildGitHubLinkAuthorizeUrl({
                redirectUri: 'https://evil.example/steal',
                state,
                codeChallenge,
              }),
            )
            expect(extractErrorReason(badRedirectExit)).toBe(
              'redirect_uri_not_allowed',
            )

            const weakStateExit = yield* Effect.exit(
              auth.buildStepUpRecoveryUrl({
                redirectUri: 'https://inbox.patchplane.dev/auth/recovery',
                state: 'short',
                codeChallenge,
              }),
            )
            expect(extractErrorReason(weakStateExit)).toBe('invalid_csrf_state')

            const weakPkceExit = yield* Effect.exit(
              auth.buildStepUpRecoveryUrl({
                redirectUri: 'https://inbox.patchplane.dev/auth/recovery',
                state,
                codeChallenge: 'too_short_pkce',
              }),
            )
            expect(extractErrorReason(weakPkceExit)).toBe(
              'invalid_pkce_code_challenge',
            )
          }).pipe(Effect.provide(services)),
        ),
        Effect.scoped,
      ),
    { arbitrary: { runs: 20 } },
  )

  it.effect(
    'Given WorkOS organization memberships and OAuth identities, When membership and GitHub ID resolution execute across valid, mismatched, malformed, >MAX_SAFE_INTEGER, and API-error responses, Then active membership requires exact org/user match and GitHub ID parsing fails closed on non-canonical or unsafe integers',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const seenUrls = yield* given(
            'a fake WorkOS HTTP backend returning active, mismatched, non-numeric, and precision-loss identities plus an error endpoint',
            Effect.sync(() => {
              const urls: Array<string> = []
              const layer = makePluginLayer((url) => {
                urls.push(url.toString())
                return Match.value(url.pathname).pipe(
                  Match.when(Str.endsWith('/organization_memberships'), () => {
                    const org = url.searchParams.get('organization_id')
                    const user = url.searchParams.get('user_id')
                    if (org === 'org_alpha' && user === 'usr_maintainer') {
                      return {
                        status: 200,
                        body: {
                          data: [
                            {
                              object: 'organization_membership',
                              id: 'om_1',
                              user_id: 'usr_maintainer',
                              organization_id: 'org_alpha',
                              status: 'active',
                              created_at: '2026-01-01T00:00:00.000Z',
                              updated_at: '2026-01-01T00:00:00.000Z',
                              role: { slug: 'admin' },
                            },
                          ],
                          list_metadata: { before: null, after: null },
                        },
                      }
                    }
                    return Match.value(org).pipe(
                      Match.when('org_mismatched', () => ({
                        status: 200,
                        body: {
                          data: [
                            {
                              object: 'organization_membership',
                              id: 'om_wrong',
                              user_id: 'usr_maintainer',
                              organization_id: 'org_other',
                              status: 'active',
                              created_at: '2026-01-01T00:00:00.000Z',
                              updated_at: '2026-01-01T00:00:00.000Z',
                              role: { slug: 'admin' },
                            },
                          ],
                          list_metadata: { before: null, after: null },
                        },
                      })),
                      Match.when('org_boom', () => ({
                        status: 403,
                        body: { message: 'forbidden_upstream' },
                      })),
                      Match.orElse(() => ({
                        status: 200,
                        body: {
                          data: [],
                          list_metadata: { before: null, after: null },
                        },
                      })),
                    )
                  }),
                  Match.when(
                    Str.endsWith('/usr_maintainer/identities'),
                    () => ({
                      status: 200,
                      body: [
                        {
                          idp_id: '424242',
                          type: 'OAuth',
                          provider: 'GithubOAuth',
                        },
                      ],
                    }),
                  ),
                  Match.when(
                    Str.endsWith('/usr_scientific/identities'),
                    () => ({
                      status: 200,
                      body: [
                        {
                          idp_id: '1e5',
                          type: 'OAuth',
                          provider: 'GithubOAuth',
                        },
                      ],
                    }),
                  ),
                  Match.when(
                    Str.endsWith('/usr_unsafe_int/identities'),
                    () => ({
                      status: 200,
                      body: [
                        {
                          idp_id: '9007199254740993',
                          type: 'OAuth',
                          provider: 'GithubOAuth',
                        },
                      ],
                    }),
                  ),
                  Match.when(Str.endsWith('/usr_no_github/identities'), () => ({
                    status: 200,
                    body: [
                      {
                        idp_id: 'google_123',
                        type: 'OAuth',
                        provider: 'GoogleOAuth',
                      },
                    ],
                  })),
                  Match.orElse(() => ({
                    status: 404,
                    body: { message: 'not_found' },
                  })),
                )
              })
              return { urls, layer }
            }),
          )

          const outcome = yield* when(
            'verifying active/mismatched/error org memberships and resolving linked GitHub user IDs',
            seenUrls.layer.pipe(
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const auth = yield* AuthIdentityPort
                  const isMemberAlpha =
                    yield* auth.verifyOrganizationMembership({
                      organizationId: OrganizationId.make('org_alpha'),
                      userId: UserId.make('usr_maintainer'),
                    })
                  const isMemberBeta = yield* auth.verifyOrganizationMembership(
                    {
                      organizationId: OrganizationId.make('org_beta'),
                      userId: UserId.make('usr_maintainer'),
                    },
                  )
                  const isMemberMismatched =
                    yield* auth.verifyOrganizationMembership({
                      organizationId: OrganizationId.make('org_mismatched'),
                      userId: UserId.make('usr_maintainer'),
                    })
                  const apiErrorExit = yield* Effect.exit(
                    auth.verifyOrganizationMembership({
                      organizationId: OrganizationId.make('org_boom'),
                      userId: UserId.make('usr_maintainer'),
                    }),
                  )
                  const validGitHub = yield* auth.getLinkedGitHubUserId({
                    userId: UserId.make('usr_maintainer'),
                  })
                  const scientificGitHub = yield* auth.getLinkedGitHubUserId({
                    userId: UserId.make('usr_scientific'),
                  })
                  const unsafeIntGitHub = yield* auth.getLinkedGitHubUserId({
                    userId: UserId.make('usr_unsafe_int'),
                  })
                  const noGitHub = yield* auth.getLinkedGitHubUserId({
                    userId: UserId.make('usr_no_github'),
                  })
                  return {
                    isMemberAlpha,
                    isMemberBeta,
                    isMemberMismatched,
                    apiErrorReason: extractErrorReason(apiErrorExit),
                    validGitHub,
                    scientificGitHub,
                    unsafeIntGitHub,
                    noGitHub,
                  }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'exact active membership passes, mismatched/absent fail closed, API errors map to AuthIdentityError, and only canonical safe decimal GitHub IDs resolve',
            Effect.sync(() => {
              expect(outcome.isMemberAlpha).toBe(true)
              expect(outcome.isMemberBeta).toBe(false)
              expect(outcome.isMemberMismatched).toBe(false)
              expect(outcome.apiErrorReason).toBeDefined()
              expect(outcome.validGitHub).toEqual(
                Option.some(GitHubUserId.make(424242)),
              )
              expect(Option.isNone(outcome.scientificGitHub)).toBe(true)
              expect(Option.isNone(outcome.unsafeIntGitHub)).toBe(true)
              expect(Option.isNone(outcome.noGitHub)).toBe(true)
              expect(
                Arr.some(
                  seenUrls.urls,
                  (u) =>
                    Str.includes('organization_id=org_alpha')(u) &&
                    Str.includes('user_id=usr_maintainer')(u) &&
                    Str.includes('statuses=active')(u),
                ),
              ).toBe(true)
            }),
          )
        }),
      ),
  )
})
