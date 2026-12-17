import * as WorkosCredentials from '@distilled.cloud/workos/Credentials'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { AuthIdentityPort } from '@patchplane/core/ports/AuthIdentityPort'
import { GitHubUserId, OrganizationId, UserId } from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import { WorkosAuthConfig, WorkosAuthPluginLive } from './workos-auth-plugin.ts'

const SafeToken = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{8,32}$/))

const makeWorkosTestLayer = (
  handler: (url: string) => { readonly status: number; readonly body: string },
) => {
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const res = handler(request.url)
        return HttpClientResponse.fromWeb(
          request,
          new Response(res.body, {
            status: res.status,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }),
    ),
  )

  return WorkosAuthPluginLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          WorkosAuthConfig,
          WorkosAuthConfig.of({
            clientId: 'client_patchplane_test',
            authorizeBaseUrl: 'https://api.workos.com',
          }),
        ),
        WorkosCredentials.credentials({
          apiKey: Redacted.make('sk_test_workos_key_1234567890'),
          apiBaseUrl: 'https://api.workos.test',
        }),
        httpLayer,
      ),
    ),
  )
}

describe('WorkOS AuthIdentityPort Plugin Properties & Scenarios (@distilled.cloud/workos)', () => {
  it.effect.prop(
    'buildGitHubLinkAuthorizeUrl enforces CSRF state + PKCE S256 and buildStepUpRecoveryUrl enforces max_age=0',
    {
      state: SafeToken,
      codeChallenge: SafeToken,
    },
    ({ state, codeChallenge }) =>
      makeWorkosTestLayer(() => ({ status: 200, body: '{}' })).pipe(
        Layer.build,
        Effect.flatMap((services) =>
          Effect.gen(function* () {
            const auth = yield* AuthIdentityPort
            const linkUrl = yield* auth.buildGitHubLinkAuthorizeUrl({
              redirectUri: 'https://inbox.patchplane.dev/auth/github/callback',
              state,
              codeChallenge,
            })
            const recoveryUrl = yield* auth.buildStepUpRecoveryUrl({
              redirectUri:
                'https://inbox.patchplane.dev/auth/recovery/callback',
              state,
            })
            expect(linkUrl).toContain('provider=GitHubOAuth')
            expect(linkUrl).toContain(`state=${state}`)
            expect(linkUrl).toContain(`code_challenge=${codeChallenge}`)
            expect(linkUrl).toContain('code_challenge_method=S256')
            expect(recoveryUrl).toContain('provider=authkit')
            expect(recoveryUrl).toContain('max_age=0')
            expect(recoveryUrl).toContain(`state=${state}`)
          }).pipe(Effect.provide(services)),
        ),
        Effect.scoped,
      ),
    { arbitrary: { runs: 20 } },
  )

  it.effect(
    'Given a WorkOS user with an active org membership and a linked GithubOAuth identity, When verifyOrganizationMembership and getLinkedGitHubUserId run, Then active membership returns true, non-member org returns false, and numeric GitHubUserId is decoded',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const layer = yield* given(
            'a WorkOS plugin wired to a fake WorkOS HTTP API returning active membership for org_acme and GithubOAuth idp_id 987654321',
            Effect.succeed(
              makeWorkosTestLayer((url) => {
                if (
                  Str.includes('/user_management/organization_memberships')(
                    url,
                  ) &&
                  Str.includes('organization_id=org_acme')(url)
                ) {
                  return {
                    status: 200,
                    body: '{"object":"list","data":[{"object":"organization_membership","id":"om_1","user_id":"user_1","organization_id":"org_acme","organization_name":"Acme","status":"active","created_at":"2026-12-17T00:00:00Z","updated_at":"2026-12-17T00:00:00Z","role":{"slug":"member"}}],"list_metadata":{"before":null,"after":null}}',
                  }
                }
                if (
                  Str.includes('/user_management/organization_memberships')(url)
                ) {
                  return {
                    status: 200,
                    body: '{"object":"list","data":[],"list_metadata":{"before":null,"after":null}}',
                  }
                }
                if (Str.includes('/identities')(url)) {
                  return {
                    status: 200,
                    body: '[{"idp_id":"google-sub-1","type":"OAuth","provider":"GoogleOAuth"},{"idp_id":"987654321","type":"OAuth","provider":"GithubOAuth"}]',
                  }
                }
                return { status: 404, body: '{}' }
              }),
            ),
          )

          const outcome = yield* when(
            'membership is checked for org_acme and org_other, and linked GitHub identity is resolved',
            layer.pipe(
              Layer.build,
              Effect.flatMap((services) =>
                Effect.gen(function* () {
                  const auth = yield* AuthIdentityPort
                  const isMember = yield* auth.verifyOrganizationMembership({
                    organizationId: OrganizationId.make('org_acme'),
                    userId: UserId.make('user_1'),
                  })
                  const isOutsider = yield* auth.verifyOrganizationMembership({
                    organizationId: OrganizationId.make('org_other'),
                    userId: UserId.make('user_1'),
                  })
                  const linkedGh = yield* auth.getLinkedGitHubUserId({
                    userId: UserId.make('user_1'),
                  })
                  return { isMember, isOutsider, linkedGh }
                }).pipe(Effect.provide(services)),
              ),
              Effect.scoped,
            ),
          )

          yield* then(
            'active org membership succeeds, non-member org returns false, and immutable numeric GitHubUserId is returned',
            Effect.sync(() => {
              expect(outcome.isMember).toBe(true)
              expect(outcome.isOutsider).toBe(false)
              expect(Option.isSome(outcome.linkedGh)).toBe(true)
              if (Option.isSome(outcome.linkedGh)) {
                expect(outcome.linkedGh.value).toBe(
                  GitHubUserId.make(987654321),
                )
              }
            }),
          )
        }),
      ),
  )
})
