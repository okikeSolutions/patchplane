import * as WorkosApi from '@distilled.cloud/workos/workos'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  AuthIdentityError,
  AuthIdentityPort,
  type AuthIdentityPortShape,
} from '@patchplane/core/ports/AuthIdentityPort'
import { GitHubUserId } from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'

export interface WorkosAuthConfigShape {
  readonly clientId: string
  readonly authorizeBaseUrl: string
}

export class WorkosAuthConfig extends Context.Service<
  WorkosAuthConfig,
  WorkosAuthConfigShape
>()('@patchplane/plugins/workos/workos-auth-plugin/WorkosAuthConfig') {}

const decodeGitHubUserIdFromString = Schema.decodeUnknownOption(
  Schema.FiniteFromString.pipe(Schema.decodeTo(GitHubUserId)),
)

const mapWorkosError = (operation: string) =>
  Effect.mapError((err: { readonly _tag: string }) =>
    AuthIdentityError.make({
      operation,
      reason: err._tag,
    }),
  )

const trimTrailingSlash = (url: string): string => {
  if (Str.endsWith('/')(url)) {
    return Str.slice(0, -1)(url)
  }
  return url
}

/**
 * Effect-native WorkOS implementation of `AuthIdentityPort` built on
 * `@distilled.cloud/workos` (zero Promise bridges; requires `@distilled.cloud/workos`
 * `Credentials` + `HttpClient` from the host runtime).
 *
 * @stability unstable
 */
export const WorkosAuthPluginLive = Layer.effect(
  AuthIdentityPort,
  Effect.gen(function* () {
    const config = yield* WorkosAuthConfig

    // Capture the Effect runtime environment needed by Distilled operations at
    // layer-build time so service methods expose zero vendor context requirements.
    const services =
      yield* Effect.context<
        Effect.Services<
          ReturnType<
            typeof WorkosApi.ListUserlandUserOrganizationMembershipsController
          >
        >
      >()

    const service: AuthIdentityPortShape = {
      verifyOrganizationMembership: ({ organizationId, userId }) =>
        WorkosApi.ListUserlandUserOrganizationMembershipsController({
          organization_id: organizationId,
          user_id: userId,
          statuses: ['active'],
          limit: 1,
        }).pipe(
          Effect.provide(services),
          Effect.map((response) => response.data.length > 0),
          mapWorkosError('WorkosAuth.verifyOrganizationMembership'),
          withObservedSpan('WorkosAuth.verifyOrganizationMembership', {
            organizationId,
          }),
        ),

      getLinkedGitHubUserId: ({ userId }) =>
        WorkosApi.GetUserlandUserIdentitiesController({ id: userId }).pipe(
          Effect.provide(services),
          Effect.map((identities) => {
            const ghIdentity = Arr.findFirst(
              identities,
              (item) => item.provider === 'GithubOAuth',
            )
            if (Option.isNone(ghIdentity)) {
              return Option.none()
            }
            return decodeGitHubUserIdFromString(ghIdentity.value.idp_id)
          }),
          mapWorkosError('WorkosAuth.getLinkedGitHubUserId'),
          withObservedSpan('WorkosAuth.getLinkedGitHubUserId'),
        ),

      buildGitHubLinkAuthorizeUrl: ({ redirectUri, state, codeChallenge }) =>
        Effect.sync(() => {
          const base = trimTrailingSlash(config.authorizeBaseUrl)
          const params = new URLSearchParams({
            client_id: config.clientId,
            provider: 'GitHubOAuth',
            redirect_uri: redirectUri,
            response_type: 'code',
            state,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
          })
          return `${base}/user_management/authorize?${params.toString()}`
        }),

      buildStepUpRecoveryUrl: ({ redirectUri, state }) =>
        Effect.sync(() => {
          const base = trimTrailingSlash(config.authorizeBaseUrl)
          const params = new URLSearchParams({
            client_id: config.clientId,
            provider: 'authkit',
            redirect_uri: redirectUri,
            response_type: 'code',
            state,
            max_age: '0',
          })
          return `${base}/user_management/authorize?${params.toString()}`
        }),
    }

    return AuthIdentityPort.of(service)
  }),
)
