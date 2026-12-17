import * as WorkosCredentials from '@distilled.cloud/workos/Credentials'
import * as WorkosApi from '@distilled.cloud/workos/workos'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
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
  readonly allowedRedirectUris: ReadonlyArray<string>
}

export class WorkosAuthConfig extends Context.Service<
  WorkosAuthConfig,
  WorkosAuthConfigShape
>()('@patchplane/plugins/workos/workos-auth-plugin/WorkosAuthConfig') {}

const STRICT_POSITIVE_DECIMAL = /^[1-9][0-9]*$/
const SAFE_STATE_PATTERN = /^[A-Za-z0-9._~-]{16,256}$/
const RFC7636_S256_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

const parseStrictGitHubUserId = (raw: string): Option.Option<GitHubUserId> => {
  if (!STRICT_POSITIVE_DECIMAL.test(raw)) {
    return Option.none()
  }
  const asBigInt = BigInt(raw)
  if (asBigInt > MAX_SAFE_BIGINT) {
    return Option.none()
  }
  return Option.some(GitHubUserId.make(Number(asBigInt)))
}

const parseStrictHttpsBaseUrl = (
  raw: string,
  operation: string,
): Effect.Effect<string, AuthIdentityError> =>
  Effect.try({
    try: () => new URL(raw),
    catch: () =>
      AuthIdentityError.make({
        operation,
        reason: 'invalid_authorize_base_url',
      }),
  }).pipe(
    Effect.flatMap((parsed) => {
      if (
        parsed.protocol !== 'https:' ||
        parsed.search !== '' ||
        parsed.hash !== '' ||
        parsed.username !== '' ||
        parsed.password !== ''
      ) {
        return AuthIdentityError.make({
          operation,
          reason: 'invalid_authorize_base_url',
        })
      }
      const normalizedPath = Str.replace(/\/+$/, '')(parsed.pathname)
      return Effect.succeed(`${parsed.origin}${normalizedPath}`)
    }),
  )

const validateStrictHttpsRedirectUri = (
  raw: string,
  operation: string,
): Effect.Effect<string, AuthIdentityError> =>
  Effect.try({
    try: () => new URL(raw),
    catch: () =>
      AuthIdentityError.make({
        operation,
        reason: 'invalid_redirect_uri',
      }),
  }).pipe(
    Effect.flatMap((parsed) => {
      if (
        parsed.protocol !== 'https:' ||
        parsed.hash !== '' ||
        parsed.username !== '' ||
        parsed.password !== ''
      ) {
        return AuthIdentityError.make({
          operation,
          reason: 'invalid_redirect_uri',
        })
      }
      return Effect.succeed(parsed.toString())
    }),
  )

const mapWorkosError = (operation: string) =>
  Effect.mapError((err: { readonly _tag: string }) =>
    AuthIdentityError.make({
      operation,
      reason: err._tag,
    }),
  )

/**
 * Effect-native WorkOS AuthKit adapter built on `@distilled.cloud/workos`
 * (zero Promise bridges). Provides:
 * - B2B organization membership verification (validating exact active org/user match)
 * - Immutable numeric `GitHubUserId` resolution from WorkOS OAuth identities
 * - Strict allowlisted CSRF + PKCE (`S256`) authorize URLs for GitHub linking
 *   and `max_age=0` lost-device passkey recovery
 *
 * Captures ONLY `WorkosCredentials.Credentials` and `HttpClient.HttpClient` in a
 * minimal `Context` so caller request spans, loggers, and clocks are preserved.
 *
 * @stability unstable
 */
export const WorkosAuthPluginLive = Layer.effect(
  AuthIdentityPort,
  Effect.gen(function* () {
    const config = yield* WorkosAuthConfig
    const credentials = yield* WorkosCredentials.Credentials
    const httpClient = yield* HttpClient.HttpClient

    const baseUrl = yield* parseStrictHttpsBaseUrl(
      config.authorizeBaseUrl,
      'WorkosAuth.init',
    )
    const validatedRedirects = yield* Effect.forEach(
      config.allowedRedirectUris,
      (uri) => validateStrictHttpsRedirectUri(uri, 'WorkosAuth.init'),
      { concurrency: 'unbounded' },
    )
    const allowedRedirectSet: ReadonlySet<string> = new Set(validatedRedirects)

    const vendorContext = Context.make(
      WorkosCredentials.Credentials,
      credentials,
    ).pipe(Context.add(HttpClient.HttpClient, httpClient))

    const validateAuthorizeParams = (input: {
      readonly operation: string
      readonly redirectUri: string
      readonly state: string
      readonly codeChallenge: string
    }): Effect.Effect<string, AuthIdentityError> =>
      Effect.gen(function* () {
        const normalizedRedirect = yield* validateStrictHttpsRedirectUri(
          input.redirectUri,
          input.operation,
        )
        if (!allowedRedirectSet.has(normalizedRedirect)) {
          return yield* AuthIdentityError.make({
            operation: input.operation,
            reason: 'redirect_uri_not_allowed',
          })
        }
        if (!SAFE_STATE_PATTERN.test(input.state)) {
          return yield* AuthIdentityError.make({
            operation: input.operation,
            reason: 'invalid_csrf_state',
          })
        }
        if (!RFC7636_S256_CHALLENGE_PATTERN.test(input.codeChallenge)) {
          return yield* AuthIdentityError.make({
            operation: input.operation,
            reason: 'invalid_pkce_code_challenge',
          })
        }
        return normalizedRedirect
      })

    const service: AuthIdentityPortShape = {
      verifyOrganizationMembership: ({ organizationId, userId }) =>
        WorkosApi.ListUserlandUserOrganizationMembershipsController({
          organization_id: String(organizationId),
          user_id: String(userId),
          statuses: ['active'],
          limit: 1,
        }).pipe(
          Effect.provide(vendorContext),
          Effect.map((response) =>
            Arr.some(
              response.data,
              (membership) =>
                membership.status === 'active' &&
                membership.organization_id === String(organizationId) &&
                membership.user_id === String(userId),
            ),
          ),
          mapWorkosError('WorkosAuth.verifyOrganizationMembership'),
          withObservedSpan('WorkosAuth.verifyOrganizationMembership'),
        ),

      getLinkedGitHubUserId: ({ userId }) =>
        WorkosApi.GetUserlandUserIdentitiesController({
          id: String(userId),
        }).pipe(
          Effect.provide(vendorContext),
          Effect.map((identities) => {
            const githubIdentity = Arr.findFirst(
              identities,
              (identity) => identity.provider === 'GithubOAuth',
            )
            if (Option.isNone(githubIdentity)) {
              return Option.none()
            }
            return parseStrictGitHubUserId(githubIdentity.value.idp_id)
          }),
          mapWorkosError('WorkosAuth.getLinkedGitHubUserId'),
          withObservedSpan('WorkosAuth.getLinkedGitHubUserId'),
        ),

      buildGitHubLinkAuthorizeUrl: ({ redirectUri, state, codeChallenge }) =>
        validateAuthorizeParams({
          operation: 'WorkosAuth.buildGitHubLinkAuthorizeUrl',
          redirectUri,
          state,
          codeChallenge,
        }).pipe(
          Effect.map((normalizedRedirect) => {
            const params = new URLSearchParams({
              client_id: config.clientId,
              redirect_uri: normalizedRedirect,
              response_type: 'code',
              provider: 'GitHubOAuth',
              state,
              code_challenge: codeChallenge,
              code_challenge_method: 'S256',
            })
            return `${baseUrl}/user_management/authorize?${params.toString()}`
          }),
        ),

      buildStepUpRecoveryUrl: ({ redirectUri, state, codeChallenge }) =>
        validateAuthorizeParams({
          operation: 'WorkosAuth.buildStepUpRecoveryUrl',
          redirectUri,
          state,
          codeChallenge,
        }).pipe(
          Effect.map((normalizedRedirect) => {
            const params = new URLSearchParams({
              client_id: config.clientId,
              redirect_uri: normalizedRedirect,
              response_type: 'code',
              provider: 'authkit',
              max_age: '0',
              state,
              code_challenge: codeChallenge,
              code_challenge_method: 'S256',
            })
            return `${baseUrl}/user_management/authorize?${params.toString()}`
          }),
        ),
    }

    return service
  }),
)
