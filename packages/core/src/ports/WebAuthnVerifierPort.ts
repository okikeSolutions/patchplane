import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { WebAuthnAssertionProof } from '@patchplane/domain/authority'
import type {
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'

export class WebAuthnVerificationError extends Schema.TaggedError<
  WebAuthnVerificationError,
  { readonly brand: unique symbol }
>()('WebAuthnVerificationError', {
  operation: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
}) {}

export interface WebAuthnPublicCredentialInput {
  readonly credentialId: WebAuthnCredentialId
  readonly publicKey: Uint8Array
  readonly signCount: number
}

export interface WebAuthnAssertionOptions {
  readonly challenge: string
  readonly rpId: string
  readonly timeout: number
  readonly userVerification: 'required'
  readonly allowCredentialIds: ReadonlyArray<WebAuthnCredentialId>
}

export interface WebAuthnRegistrationOptions {
  readonly challenge: string
  readonly rp: {
    readonly id: string
    readonly name: string
  }
  readonly user: {
    readonly id: string
    readonly name: string
    readonly displayName: string
  }
  readonly pubKeyCredParams: ReadonlyArray<{
    readonly type: 'public-key'
    readonly alg: number
  }>
  readonly timeout: number
  readonly attestation: 'none' | 'direct' | 'indirect' | 'enterprise'
  readonly excludeCredentials: ReadonlyArray<{
    readonly id: WebAuthnCredentialId
    readonly type: 'public-key'
  }>
  readonly authenticatorSelection: {
    readonly residentKey: 'required' | 'preferred' | 'discouraged'
    readonly userVerification: 'required'
  }
}

export interface VerifiedWebAuthnRegistration {
  readonly credentialId: WebAuthnCredentialId
  readonly publicKey: Uint8Array
  readonly signCount: number
}

export interface WebAuthnVerifierPortShape {
  /**
   * Creates in-page WebAuthn authentication options bound to Patchplane's
   * canonical S-02 challenge digest (`userVerification: 'required'`, `<= 120s`).
   */
  readonly createAssertionOptions: (input: {
    readonly rpId: string
    readonly challengeDigest: Sha256Hex
    readonly allowedCredentialIds: ReadonlyArray<WebAuthnCredentialId>
    readonly timeoutMs: number
  }) => Effect.Effect<WebAuthnAssertionOptions, WebAuthnVerificationError>

  /**
   * Cryptographically verifies a browser WebAuthn assertion against the
   * expected origin, RP ID, canonical challenge digest, and stored public key,
   * returning a Patchplane-owned `WebAuthnAssertionProof`.
   */
  readonly verifyAssertion: (input: {
    readonly challengeId: WebAuthnChallengeId
    readonly rpId: string
    readonly expectedOrigin: string
    readonly expectedDigest: Sha256Hex
    readonly credential: WebAuthnPublicCredentialInput
    readonly rawResponseJson: string
  }) => Effect.Effect<WebAuthnAssertionProof, WebAuthnVerificationError>

  /**
   * Creates WebAuthn passkey registration options for enrolling a maintainer's
   * passkey inside the Web Decision Inbox.
   */
  readonly createRegistrationOptions: (input: {
    readonly rpId: string
    readonly rpName: string
    readonly userId: UserId
    readonly userDisplayName: string
    readonly challenge: string
    readonly existingCredentialIds: ReadonlyArray<WebAuthnCredentialId>
  }) => Effect.Effect<WebAuthnRegistrationOptions, WebAuthnVerificationError>

  /**
   * Cryptographically verifies a WebAuthn registration attestation response.
   */
  readonly verifyRegistration: (input: {
    readonly expectedChallenge: string
    readonly expectedOrigin: string
    readonly expectedRpId: string
    readonly rawResponseJson: string
  }) => Effect.Effect<VerifiedWebAuthnRegistration, WebAuthnVerificationError>
}

export class WebAuthnVerifierPort extends Context.Service<
  WebAuthnVerifierPort,
  WebAuthnVerifierPortShape
>()('@patchplane/core/ports/WebAuthnVerifierPort') {}
