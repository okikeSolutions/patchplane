import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Base64Url from 'effect/encoding/Base64Url'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Num from 'effect/Number'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  WebAuthnVerificationError,
  WebAuthnVerifierPort,
  type WebAuthnVerifierPortShape,
} from '@patchplane/core/ports/WebAuthnVerifierPort'
import {
  type WebAuthnAssertionProof,
  WEBAUTHN_CHALLENGE_MAX_TTL_MS,
} from '@patchplane/domain/authority'
import { WebAuthnCredentialId } from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'

const AuthenticationResponseSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  rawId: Schema.NonEmptyString,
  type: Schema.Literal('public-key'),
  response: Schema.Struct({
    clientDataJSON: Schema.NonEmptyString,
    authenticatorData: Schema.NonEmptyString,
    signature: Schema.NonEmptyString,
    userHandle: Schema.optional(Schema.String),
  }),
  clientExtensionResults: Schema.Record(Schema.String, Schema.Unknown),
})

const RegistrationResponseSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  rawId: Schema.NonEmptyString,
  type: Schema.Literal('public-key'),
  response: Schema.Struct({
    clientDataJSON: Schema.NonEmptyString,
    attestationObject: Schema.NonEmptyString,
  }),
  clientExtensionResults: Schema.Record(Schema.String, Schema.Unknown),
})

const decodeAuthResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(AuthenticationResponseSchema),
)

const decodeRegResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(RegistrationResponseSchema),
)

const encodeBase64Url = (input: string): string =>
  Base64Url.encode(new TextEncoder().encode(input))

/**
 * Cryptographic FIDO2 / WebAuthn verifier built on `@simplewebauthn/server`
 * (uses standard Web Crypto; runs identically on Cloudflare Workers, Bun, and
 * Node with zero hand-rolled CBOR/COSE/signature math).
 *
 * Its 4 `Effect.tryPromise` bridges are explicitly registered in
 * `config/effect-boundaries.json` and documented in `docs/v2-effect-boundaries.md`.
 */
export const SimpleWebAuthnVerifierLive = Layer.succeed(
  WebAuthnVerifierPort,
  WebAuthnVerifierPort.of({
    createAssertionOptions: (input) =>
      Effect.gen(function* () {
        const clampedTimeout = Num.clamp(input.timeoutMs, {
          minimum: 1_000,
          maximum: WEBAUTHN_CHALLENGE_MAX_TTL_MS,
        })
        const challengeBytes = new TextEncoder().encode(input.challengeDigest)
        const options = yield* Effect.tryPromise({
          try: () =>
            generateAuthenticationOptions({
              rpID: input.rpId,
              challenge: challengeBytes,
              timeout: clampedTimeout,
              userVerification: 'required' as const,
              allowCredentials: Arr.map(input.allowedCredentialIds, (id) => ({
                id: String(id),
              })),
            }),
          catch: () =>
            WebAuthnVerificationError.make({
              operation: 'createAssertionOptions',
              reason: 'options_generation_failed',
            }),
        })
        return {
          challenge: options.challenge,
          rpId: options.rpId ?? input.rpId,
          timeout: options.timeout ?? clampedTimeout,
          userVerification: 'required' as const,
          allowCredentialIds: input.allowedCredentialIds,
        }
      }).pipe(withObservedSpan('SimpleWebAuthn.createAssertionOptions')),

    verifyAssertion: (input) =>
      Effect.gen(function* () {
        const decodedOpt = decodeAuthResponse(input.rawResponseJson)
        if (Option.isNone(decodedOpt)) {
          return yield* WebAuthnVerificationError.make({
            operation: 'verifyAssertion',
            reason: 'malformed_assertion_response',
          })
        }
        const decoded = decodedOpt.value
        const expectedCredentialId = String(input.credential.credentialId)
        if (
          decoded.id !== expectedCredentialId ||
          decoded.rawId !== expectedCredentialId
        ) {
          return yield* WebAuthnVerificationError.make({
            operation: 'verifyAssertion',
            reason: 'credential_id_mismatch',
          })
        }
        const responseBody = Match.value(decoded.response.userHandle).pipe(
          Match.when(Match.string, (userHandle) => ({
            clientDataJSON: decoded.response.clientDataJSON,
            authenticatorData: decoded.response.authenticatorData,
            signature: decoded.response.signature,
            userHandle,
          })),
          Match.orElse(() => ({
            clientDataJSON: decoded.response.clientDataJSON,
            authenticatorData: decoded.response.authenticatorData,
            signature: decoded.response.signature,
          })),
        )
        const responsePayload: AuthenticationResponseJSON = {
          id: decoded.id,
          rawId: decoded.rawId,
          type: decoded.type,
          response: responseBody,
          clientExtensionResults: decoded.clientExtensionResults,
        }
        const expectedChallengeB64Url = encodeBase64Url(input.expectedDigest)
        const verification = yield* Effect.tryPromise({
          try: () =>
            verifyAuthenticationResponse({
              response: responsePayload,
              expectedChallenge: expectedChallengeB64Url,
              expectedOrigin: input.expectedOrigin,
              expectedRPID: input.rpId,
              requireUserVerification: true,
              credential: {
                id: expectedCredentialId,
                publicKey: new Uint8Array(input.credential.publicKey),
                counter: input.credential.signCount,
              },
            }),
          catch: () =>
            WebAuthnVerificationError.make({
              operation: 'verifyAssertion',
              reason: 'assertion_verification_failed',
            }),
        })

        if (
          !verification.verified ||
          !verification.authenticationInfo.userVerified
        ) {
          return yield* WebAuthnVerificationError.make({
            operation: 'verifyAssertion',
            reason: 'user_verification_or_signature_failed',
          })
        }

        const newCounter = verification.authenticationInfo.newCounter
        // WebAuthn L3 §7.2: synced passkeys may report signCount === 0, whereas
        // hardware authenticators with non-zero counters must strictly increase.
        if (
          (input.credential.signCount > 0 || newCounter > 0) &&
          newCounter <= input.credential.signCount
        ) {
          return yield* WebAuthnVerificationError.make({
            operation: 'verifyAssertion',
            reason: 'sign_count_rollback',
          })
        }

        const proof: WebAuthnAssertionProof = {
          challengeId: input.challengeId,
          credentialId: input.credential.credentialId,
          rpId: input.rpId,
          userVerified: verification.authenticationInfo.userVerified,
          signCount: newCounter,
          presentedDigest: input.expectedDigest,
        }
        return proof
      }).pipe(withObservedSpan('SimpleWebAuthn.verifyAssertion')),

    createRegistrationOptions: (input) =>
      Effect.gen(function* () {
        const challengeBytes = new TextEncoder().encode(input.challenge)
        const userIdBytes = new TextEncoder().encode(String(input.userId))
        const options = yield* Effect.tryPromise({
          try: () =>
            generateRegistrationOptions({
              rpID: input.rpId,
              rpName: input.rpName,
              userID: userIdBytes,
              userName: String(input.userId),
              userDisplayName: input.userDisplayName,
              challenge: challengeBytes,
              timeout: WEBAUTHN_CHALLENGE_MAX_TTL_MS,
              attestationType: 'none',
              authenticatorSelection: {
                residentKey: 'preferred',
                userVerification: 'required' as const,
              },
              excludeCredentials: Arr.map(
                input.existingCredentialIds,
                (id) => ({
                  id: String(id),
                }),
              ),
            }),
          catch: () =>
            WebAuthnVerificationError.make({
              operation: 'createRegistrationOptions',
              reason: 'registration_options_failed',
            }),
        })
        return {
          challenge: options.challenge,
          rp: {
            id: options.rp.id ?? input.rpId,
            name: options.rp.name,
          },
          user: {
            id: options.user.id,
            name: options.user.name,
            displayName: options.user.displayName,
          },
          pubKeyCredParams: Arr.map(options.pubKeyCredParams, (param) => ({
            type: 'public-key' as const,
            alg: param.alg,
          })),
          timeout: options.timeout ?? WEBAUTHN_CHALLENGE_MAX_TTL_MS,
          attestation: 'none' as const,
          excludeCredentials: Arr.map(input.existingCredentialIds, (id) => ({
            id,
            type: 'public-key' as const,
          })),
          authenticatorSelection: {
            residentKey: 'preferred' as const,
            userVerification: 'required' as const,
          },
        }
      }).pipe(withObservedSpan('SimpleWebAuthn.createRegistrationOptions')),

    verifyRegistration: (input) =>
      Effect.gen(function* () {
        const decodedOpt = decodeRegResponse(input.rawResponseJson)
        if (Option.isNone(decodedOpt)) {
          return yield* WebAuthnVerificationError.make({
            operation: 'verifyRegistration',
            reason: 'malformed_registration_response',
          })
        }
        const expectedChallengeB64Url = encodeBase64Url(input.expectedChallenge)
        const verification = yield* Effect.tryPromise({
          try: () =>
            verifyRegistrationResponse({
              response: decodedOpt.value,
              expectedChallenge: expectedChallengeB64Url,
              expectedOrigin: input.expectedOrigin,
              expectedRPID: input.expectedRpId,
              requireUserVerification: true,
            }),
          catch: () =>
            WebAuthnVerificationError.make({
              operation: 'verifyRegistration',
              reason: 'registration_verification_failed',
            }),
        })

        const info = verification.registrationInfo
        if (!verification.verified || info === undefined) {
          return yield* WebAuthnVerificationError.make({
            operation: 'verifyRegistration',
            reason: 'registration_not_verified',
          })
        }

        return {
          credentialId: WebAuthnCredentialId.make(info.credential.id),
          publicKey: new Uint8Array(info.credential.publicKey),
          signCount: info.credential.counter,
        }
      }).pipe(withObservedSpan('SimpleWebAuthn.verifyRegistration')),
  } satisfies WebAuthnVerifierPortShape),
)
