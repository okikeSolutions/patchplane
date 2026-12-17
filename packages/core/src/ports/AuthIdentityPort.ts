import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type {
  GitHubUserId,
  OrganizationId,
  UserId,
} from '@patchplane/domain/ids'

export class AuthIdentityError extends Schema.TaggedError<
  AuthIdentityError,
  { readonly brand: unique symbol }
>()('AuthIdentityError', {
  operation: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
}) {}

export interface AuthIdentityPortShape {
  /** Verifies that `userId` holds an active membership in `organizationId`. */
  readonly verifyOrganizationMembership: (input: {
    readonly organizationId: OrganizationId
    readonly userId: UserId
  }) => Effect.Effect<boolean, AuthIdentityError>

  /**
   * Resolves the immutable numeric GitHub user ID linked via OAuth proof
   * (never relying on mutable GitHub usernames/logins).
   */
  readonly getLinkedGitHubUserId: (input: {
    readonly userId: UserId
  }) => Effect.Effect<Option.Option<GitHubUserId>, AuthIdentityError>

  /**
   * Constructs a CSRF + PKCE (`S256`) OAuth authorization URL for linking a
   * GitHub identity inside an authenticated session.
   */
  readonly buildGitHubLinkAuthorizeUrl: (input: {
    readonly redirectUri: string
    readonly state: string
    readonly codeChallenge: string
  }) => Effect.Effect<string, AuthIdentityError>

  /**
   * Constructs an AuthKit `max_age=0` re-authentication URL with CSRF + PKCE
   * (`S256`) used for lost-device passkey enrollment recovery.
   */
  readonly buildStepUpRecoveryUrl: (input: {
    readonly redirectUri: string
    readonly state: string
    readonly codeChallenge: string
  }) => Effect.Effect<string, AuthIdentityError>
}

export class AuthIdentityPort extends Context.Service<
  AuthIdentityPort,
  AuthIdentityPortShape
>()('@patchplane/core/ports/AuthIdentityPort') {}
