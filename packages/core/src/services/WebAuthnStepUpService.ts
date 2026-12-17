import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import type { WebAuthnAssertionProof } from '@patchplane/domain/authority'
import {
  AuthorizationDeniedError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import type {
  OrganizationId,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'
import {
  AuthorityStore,
  type StoredWebAuthnCredential,
} from '../ports/AuthorityStore.ts'
import {
  type WebAuthnVerificationError,
  WebAuthnVerifierPort,
} from '../ports/WebAuthnVerifierPort.ts'
import { AuthorityPolicyConfig } from './AuthorityService.ts'

export interface WebAuthnStepUpServiceShape {
  /**
   * Cryptographically verifies a WebAuthn passkey registration attestation
   * against the configured Inbox RP ID and persists the public key under
   * tenant-scoped RLS.
   */
  readonly enrollPasskey: (input: {
    readonly organizationId: OrganizationId
    readonly userId: UserId
    readonly expectedChallenge: string
    readonly expectedOrigin: string
    readonly rawResponseJson: string
  }) => Effect.Effect<
    StoredWebAuthnCredential,
    WebAuthnVerificationError | StoragePersistenceError
  >

  /**
   * Cryptographically verifies a browser WebAuthn assertion against the stored
   * passkey `publicKey` and unconsumed `webauthn_challenges` record, then
   * persists the verified `WebAuthnAssertionProof` so the subsequent
   * reference-only `ChangeRequestEntity.ConfirmHumanAttestedDecision` RPC can
   * atomically consume it without ever carrying raw WebAuthn JSON (S-02 / S-06).
   */
  readonly verifyAndRecordAssertion: (input: {
    readonly organizationId: OrganizationId
    readonly actorUserId: UserId
    readonly challengeId: WebAuthnChallengeId
    readonly credentialId: WebAuthnCredentialId
    readonly expectedOrigin: string
    readonly rawResponseJson: string
  }) => Effect.Effect<
    WebAuthnAssertionProof,
    | AuthorizationDeniedError
    | WebAuthnVerificationError
    | StoragePersistenceError
  >
}

export class WebAuthnStepUpService extends Context.Service<
  WebAuthnStepUpService,
  WebAuthnStepUpServiceShape
>()('@patchplane/core/services/WebAuthnStepUpService') {}

/**
 * Vendor-agnostic WebAuthn enrollment & assertion verification orchestrator
 * composing `WebAuthnVerifierPort`, `AuthorityStore`, and `AuthorityPolicyConfig`.
 *
 * @stability unstable
 */
export const WebAuthnStepUpServiceLive = Layer.effect(
  WebAuthnStepUpService,
  Effect.gen(function* () {
    const store = yield* AuthorityStore
    const verifier = yield* WebAuthnVerifierPort
    const policy = yield* AuthorityPolicyConfig

    const service: WebAuthnStepUpServiceShape = {
      enrollPasskey: (input) =>
        Effect.gen(function* () {
          const verified = yield* verifier.verifyRegistration({
            expectedChallenge: input.expectedChallenge,
            expectedOrigin: input.expectedOrigin,
            expectedRpId: policy.expectedInboxRpId,
            rawResponseJson: input.rawResponseJson,
          })
          const nowMs = yield* Clock.currentTimeMillis
          const credential: StoredWebAuthnCredential = {
            credentialId: verified.credentialId,
            organizationId: input.organizationId,
            userId: input.userId,
            rpId: policy.expectedInboxRpId,
            publicKey: verified.publicKey,
            signCount: verified.signCount,
          }
          yield* store.registerWebAuthnCredential({
            credential,
            createdAtMs: nowMs,
          })
          return credential
        }).pipe(withObservedSpan('WebAuthnStepUp.enrollPasskey')),

      verifyAndRecordAssertion: (input) =>
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis
          const maybeChallenge = yield* store.getWebAuthnChallenge({
            organizationId: input.organizationId,
            challengeId: input.challengeId,
          })
          if (Option.isNone(maybeChallenge)) {
            return yield* AuthorizationDeniedError.make({
              reason: 'challenge_invalid_or_expired',
              surface: 'web_inbox',
            })
          }
          const challenge = maybeChallenge.value
          if (
            challenge.consumedAtMs !== undefined ||
            nowMs > challenge.expiresAtMs ||
            challenge.organizationId !== input.organizationId ||
            challenge.actorUserId !== input.actorUserId ||
            challenge.rpId !== policy.expectedInboxRpId
          ) {
            return yield* AuthorizationDeniedError.make({
              reason: 'challenge_invalid_or_expired',
              surface: 'web_inbox',
            })
          }

          const maybeCredential = yield* store.getWebAuthnCredential({
            organizationId: input.organizationId,
            userId: input.actorUserId,
            credentialId: input.credentialId,
          })
          if (Option.isNone(maybeCredential)) {
            return yield* AuthorizationDeniedError.make({
              reason: 'webauthn_required',
              surface: 'web_inbox',
            })
          }
          const credential = maybeCredential.value
          if (credential.rpId !== policy.expectedInboxRpId) {
            return yield* AuthorizationDeniedError.make({
              reason: 'webauthn_rp_id_mismatch',
              surface: 'web_inbox',
            })
          }

          const proof = yield* verifier.verifyAssertion({
            challengeId: challenge.challengeId,
            rpId: policy.expectedInboxRpId,
            expectedOrigin: input.expectedOrigin,
            expectedDigest: challenge.expectedDigest,
            credential: {
              credentialId: credential.credentialId,
              publicKey: credential.publicKey,
              signCount: credential.signCount,
            },
            rawResponseJson: input.rawResponseJson,
          })

          yield* store.recordVerifiedWebAuthnProof({
            organizationId: input.organizationId,
            proof,
          })

          return proof
        }).pipe(withObservedSpan('WebAuthnStepUp.verifyAndRecordAssertion')),
    }

    return service
  }),
)
