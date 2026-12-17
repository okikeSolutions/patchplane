import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Base64Url from 'effect/encoding/Base64Url'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { AuthorityStore } from '@patchplane/core/ports/AuthorityStore'
import {
  type WebAuthnVerificationError,
  WebAuthnVerifierPort,
} from '@patchplane/core/ports/WebAuthnVerifierPort'
import { DefaultAuthorityPolicyConfigLayer } from '@patchplane/core/services/AuthorityService'
import {
  WebAuthnStepUpService,
  WebAuthnStepUpServiceLive,
} from '@patchplane/core/services/WebAuthnStepUpService'
import { makeInMemoryAuthorityStore } from '@patchplane/core/testing/InMemoryAuthorityStore'
import {
  computeWebAuthnChallengeDigest,
  WEBAUTHN_CHALLENGE_MAX_TTL_MS,
} from '@patchplane/domain/authority'
import {
  CommandId,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  Sha256Hex,
  UserId,
  WebAuthnChallengeId,
  WebAuthnCredentialId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import { SimpleWebAuthnVerifierLive } from './simplewebauthn-verifier.ts'

const encodeJsonEffect = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

class TestCryptoError extends Schema.TaggedError<
  TestCryptoError,
  { readonly brand: unique symbol }
>()('TestCryptoError', {
  operation: Schema.String,
}) {}

/**
 * Encodes an uncompressed P-256 public key (0x04 || x(32) || y(32)) into a
 * minimal CBOR COSE_Key map (kty=2 EC2, alg=-7 ES256, crv=1 P-256, x, y).
 */
const encodeP256CoseKey = (uncompressed: Uint8Array): Uint8Array => {
  const x = uncompressed.slice(1, 33)
  const y = uncompressed.slice(33, 65)
  const header = new Uint8Array([
    0xa5, // map(5)
    0x01,
    0x02, // 1: 2 (kty: EC2)
    0x03,
    0x26, // 3: -7 (alg: ES256)
    0x20,
    0x01, // -1: 1 (crv: P-256)
    0x21,
    0x58,
    0x20, // -2: bytes(32)
  ])
  const yHeader = new Uint8Array([
    0x22,
    0x58,
    0x20, // -3: bytes(32)
  ])
  const out = new Uint8Array(
    header.length + x.length + yHeader.length + y.length,
  )
  out.set(header, 0)
  out.set(x, header.length)
  out.set(yHeader, header.length + x.length)
  out.set(y, header.length + x.length + yHeader.length)
  return out
}

const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(a.length + b.length))
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** Converts IEEE P1363 (r || s, 64 bytes) ECDSA signature to ASN.1 DER. */
const p1363ToDer = (sig: Uint8Array): Uint8Array => {
  const encodeInt = (raw: Uint8Array): Uint8Array => {
    let start = 0
    while (start < raw.length - 1 && raw[start] === 0) {
      start += 1
    }
    const trimmed = raw.slice(start)
    const body = Match.value((trimmed[0] ?? 0) >= 0x80).pipe(
      Match.when(true, () => concatBytes(new Uint8Array([0]), trimmed)),
      Match.when(false, () => trimmed),
      Match.exhaustive,
    )
    return concatBytes(new Uint8Array([0x02, body.length]), body)
  }
  const r = encodeInt(sig.slice(0, 32))
  const s = encodeInt(sig.slice(32, 64))
  const seq = concatBytes(r, s)
  return concatBytes(new Uint8Array([0x30, seq.length]), seq)
}

const concatMany = (
  chunks: ReadonlyArray<Uint8Array>,
): Uint8Array<ArrayBuffer> => {
  let total = 0
  for (const c of chunks) {
    total += c.length
  }
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

const buildNoneAttestationRegistration = (input: {
  readonly credentialIdBytes: Uint8Array
  readonly rpId: string
  readonly origin: string
  readonly challengeB64Url: string
  readonly cosePubKey: Uint8Array
  readonly signCount: number
}) =>
  Effect.gen(function* () {
    const rpIdHashBuf = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.rpId)),
      catch: () => TestCryptoError.make({ operation: 'digest_reg_rp_id' }),
    })
    const rpIdHash = new Uint8Array(rpIdHashBuf)
    const flagsAndCounter = new Uint8Array(5)
    flagsAndCounter[0] = 0x45 // UP (0x01) | UV (0x04) | AT (0x40)
    new DataView(flagsAndCounter.buffer).setUint32(1, input.signCount, false)
    const aaguid = new Uint8Array(16)
    const credIdLen = new Uint8Array(2)
    new DataView(credIdLen.buffer).setUint16(
      0,
      input.credentialIdBytes.length,
      false,
    )
    const authData = concatMany([
      rpIdHash,
      flagsAndCounter,
      aaguid,
      credIdLen,
      input.credentialIdBytes,
      input.cosePubKey,
    ])
    const authDataLenHeader = Match.value(authData.length < 256).pipe(
      Match.when(true, () => new Uint8Array([0x58, authData.length])),
      Match.when(
        false,
        () =>
          new Uint8Array([0x59, authData.length >> 8, authData.length & 0xff]),
      ),
      Match.exhaustive,
    )
    // CBOR map(3): { "fmt": "none", "attStmt": {}, "authData": <bytes> }
    const enc = new TextEncoder()
    const attestationObject = concatMany([
      new Uint8Array([0xa3, 0x63]),
      enc.encode('fmt'),
      new Uint8Array([0x64]),
      enc.encode('none'),
      new Uint8Array([0x67]),
      enc.encode('attStmt'),
      new Uint8Array([0xa0, 0x68]),
      enc.encode('authData'),
      authDataLenHeader,
      authData,
    ])
    const clientDataStr = yield* encodeJsonEffect({
      type: 'webauthn.create',
      challenge: input.challengeB64Url,
      origin: input.origin,
      crossOrigin: false,
    })
    const credIdB64Url = Base64Url.encode(input.credentialIdBytes)
    return yield* encodeJsonEffect({
      id: credIdB64Url,
      rawId: credIdB64Url,
      type: 'public-key',
      response: {
        clientDataJSON: Base64Url.encode(enc.encode(clientDataStr)),
        attestationObject: Base64Url.encode(attestationObject),
      },
      clientExtensionResults: {},
    })
  })

const buildSignedWebAuthnAssertion = (input: {
  readonly credentialId: string
  readonly rpId: string
  readonly origin: string
  readonly challengeB64Url: string
  readonly signCount: number
  readonly userVerified: boolean
  readonly privateKey: CryptoKey
  readonly userHandle?: string
}) =>
  Effect.gen(function* () {
    const rpIdHashBuf = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.rpId)),
      catch: () => TestCryptoError.make({ operation: 'digest_rp_id' }),
    })
    const rpIdHash = new Uint8Array(rpIdHashBuf)
    const flags = Match.value(input.userVerified).pipe(
      Match.when(true, () => 0x05), // UP | UV
      Match.when(false, () => 0x01), // UP only
      Match.exhaustive,
    )
    const authData = new Uint8Array(37)
    authData.set(rpIdHash, 0)
    authData[32] = flags
    const view = new DataView(authData.buffer)
    view.setUint32(33, input.signCount, false)

    const clientDataStr = yield* encodeJsonEffect({
      type: 'webauthn.get',
      challenge: input.challengeB64Url,
      origin: input.origin,
      crossOrigin: false,
    })
    const clientDataBytes = new TextEncoder().encode(clientDataStr)
    const clientDataHashBuf = yield* Effect.tryPromise({
      try: () => crypto.subtle.digest('SHA-256', clientDataBytes),
      catch: () => TestCryptoError.make({ operation: 'digest_client_data' }),
    })
    const clientDataHash = new Uint8Array(clientDataHashBuf)
    const signedPayload = concatBytes(authData, clientDataHash)
    const rawSigBuf = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          input.privateKey,
          signedPayload,
        ),
      catch: () => TestCryptoError.make({ operation: 'sign_assertion' }),
    })
    const derSig = p1363ToDer(new Uint8Array(rawSigBuf))

    const responseObj = Match.value(input.userHandle).pipe(
      Match.when(Match.string, (userHandle) => ({
        clientDataJSON: Base64Url.encode(clientDataBytes),
        authenticatorData: Base64Url.encode(authData),
        signature: Base64Url.encode(derSig),
        userHandle,
      })),
      Match.orElse(() => ({
        clientDataJSON: Base64Url.encode(clientDataBytes),
        authenticatorData: Base64Url.encode(authData),
        signature: Base64Url.encode(derSig),
      })),
    )

    return yield* encodeJsonEffect({
      id: input.credentialId,
      rawId: input.credentialId,
      type: 'public-key',
      response: responseObj,
      clientExtensionResults: {},
    })
  })

const extractWebAuthnFailure = (
  exit: Exit.Exit<unknown, WebAuthnVerificationError>,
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

const SafeNonce = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{8,24}$/))

describe('SimpleWebAuthnVerifierLive Cryptographic FIDO2 Scenarios (@simplewebauthn/server)', () => {
  it.effect.prop(
    'createAssertionOptions and createRegistrationOptions clamp timeout to 2 minutes, require userVerification, and return complete browser-usable WebAuthn options',
    {
      nonce: SafeNonce,
      requestedTimeout: Schema.Int.check(
        Schema.isBetween({ minimum: 500, maximum: 600_000 }),
      ),
    },
    ({ nonce, requestedTimeout }) =>
      SimpleWebAuthnVerifierLive.pipe(
        Layer.build,
        Effect.flatMap((services) =>
          Effect.gen(function* () {
            const verifier = yield* WebAuthnVerifierPort
            const orgId = OrganizationId.make('org_webauthn')
            const crKey = makeChangeRequestKey({
              organizationId: orgId,
              installationId: InstallationId.make('42'),
              repositoryNodeId: RepositoryNodeId.make('R_wa'),
              pullRequestNumber: PullRequestNumber.make(1),
            })
            const digest = computeWebAuthnChallengeDigest({
              commandId: CommandId.make('cmd_wa'),
              actionKind: 'requirement_approval',
              expectedDecisionVersion: 0,
              proposalVersionDigest: Sha256Hex.make(Str.repeat(64)('d')),
              actorUserId: UserId.make('usr_wa'),
              changeRequestKey: crKey,
              nonce,
              expiresAtMs: 1_800_000_000_000,
            })
            const existingCred = WebAuthnCredentialId.make('cred_test_1')
            const options = yield* verifier.createAssertionOptions({
              rpId: 'inbox.patchplane.dev',
              challengeDigest: digest,
              allowedCredentialIds: [existingCred],
              timeoutMs: requestedTimeout,
            })
            expect(options.userVerification).toBe('required')
            expect(options.timeout).toBeLessThanOrEqual(
              WEBAUTHN_CHALLENGE_MAX_TTL_MS,
            )
            expect(options.timeout).toBeGreaterThanOrEqual(1_000)
            expect(options.challenge).toBe(
              Base64Url.encode(new TextEncoder().encode(digest)),
            )

            const regOptions = yield* verifier.createRegistrationOptions({
              rpId: 'inbox.patchplane.dev',
              rpName: 'Patchplane Inbox',
              userId: UserId.make('usr_wa'),
              userDisplayName: 'Maintainer',
              challenge: nonce,
              existingCredentialIds: [existingCred],
            })
            expect(regOptions.rp.id).toBe('inbox.patchplane.dev')
            expect(regOptions.rp.name).toBe('Patchplane Inbox')
            expect(regOptions.user.displayName).toBe('Maintainer')
            expect(regOptions.pubKeyCredParams.length).toBeGreaterThan(0)
            expect(regOptions.excludeCredentials).toEqual([
              { id: existingCred, type: 'public-key' },
            ])
            expect(regOptions.authenticatorSelection.userVerification).toBe(
              'required',
            )
            expect(regOptions.timeout).toBeLessThanOrEqual(
              WEBAUTHN_CHALLENGE_MAX_TTL_MS,
            )
          }).pipe(Effect.provide(services)),
        ),
        Effect.scoped,
      ),
    { arbitrary: { runs: 15 } },
  )

  it.effect(
    'Given a genuine ECDSA P-256 passkey and canonical S-02 digest, When verifyAssertion and WebAuthnStepUpService validate valid, synced-passkey 0->0, hardware counter rollback, credential-ID mismatch, UV-false, wrong-RP, wrong-origin, tampered-digest, and malformed responses, Then only genuine L3-compliant assertions succeed and persist a verified proof',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'an ECDSA P-256 COSE passkey, canonical S-02 digest, and genuine vs hostile signed WebAuthn assertions',
            Effect.gen(function* () {
              const keyPair = yield* Effect.tryPromise({
                try: () =>
                  crypto.subtle.generateKey(
                    { name: 'ECDSA', namedCurve: 'P-256' },
                    true,
                    ['sign', 'verify'],
                  ),
                catch: () =>
                  TestCryptoError.make({ operation: 'generate_key' }),
              })
              const rawPubBuf = yield* Effect.tryPromise({
                try: () => crypto.subtle.exportKey('raw', keyPair.publicKey),
                catch: () => TestCryptoError.make({ operation: 'export_key' }),
              })
              const cosePubKey = encodeP256CoseKey(new Uint8Array(rawPubBuf))
              const credentialId = WebAuthnCredentialId.make(
                'Y3JlZF9wMjU2X3Rlc3RfMQ',
              )
              const wrongCredentialId = WebAuthnCredentialId.make(
                'd3JvbmdfY3JlZF9pZF8y',
              )
              const rpId = 'inbox.patchplane.dev'
              const origin = 'https://inbox.patchplane.dev'
              const orgId = OrganizationId.make('org_crypto')
              const crKey = makeChangeRequestKey({
                organizationId: orgId,
                installationId: InstallationId.make('88'),
                repositoryNodeId: RepositoryNodeId.make('R_crypto'),
                pullRequestNumber: PullRequestNumber.make(5),
              })
              const digest = computeWebAuthnChallengeDigest({
                commandId: CommandId.make('cmd_crypto_1'),
                actionKind: 'policy_budget_egress_change',
                expectedDecisionVersion: 2,
                proposalVersionDigest: Sha256Hex.make(Str.repeat(64)('e')),
                actorUserId: UserId.make('usr_maintainer'),
                changeRequestKey: crKey,
                nonce: 'nonce_crypto_1',
                expiresAtMs: 1_800_000_000_000,
              })
              const challengeB64Url = Base64Url.encode(
                new TextEncoder().encode(digest),
              )
              const wrongDigestB64Url = Base64Url.encode(
                new TextEncoder().encode(Str.repeat(64)('f')),
              )

              const validJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin,
                challengeB64Url,
                signCount: 7,
                userVerified: true,
                privateKey: keyPair.privateKey,
                userHandle: Base64Url.encode(
                  new TextEncoder().encode('usr_maintainer'),
                ),
              })
              const syncedZeroJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin,
                challengeB64Url,
                signCount: 0,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })
              const rollbackEqualJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin,
                challengeB64Url,
                signCount: 6,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })
              const rollbackLowerJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin,
                challengeB64Url,
                signCount: 5,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })
              const wrongCredIdJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(wrongCredentialId),
                rpId,
                origin,
                challengeB64Url,
                signCount: 7,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })
              const noUvJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin,
                challengeB64Url,
                signCount: 7,
                userVerified: false,
                privateKey: keyPair.privateKey,
              })
              const wrongDigestJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin,
                challengeB64Url: wrongDigestB64Url,
                signCount: 7,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })
              const wrongOriginJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId,
                origin: 'https://evil.example',
                challengeB64Url,
                signCount: 7,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })
              const wrongRpJson = yield* buildSignedWebAuthnAssertion({
                credentialId: String(credentialId),
                rpId: 'evil.example',
                origin,
                challengeB64Url,
                signCount: 7,
                userVerified: true,
                privateKey: keyPair.privateKey,
              })

              return {
                orgId,
                crKey,
                cosePubKey,
                credentialId,
                rpId,
                origin,
                digest,
                validJson,
                syncedZeroJson,
                rollbackEqualJson,
                rollbackLowerJson,
                wrongCredIdJson,
                noUvJson,
                wrongDigestJson,
                wrongOriginJson,
                wrongRpJson,
              }
            }),
          )

          const results = yield* when(
            'SimpleWebAuthnVerifierLive and WebAuthnStepUpServiceLive verify each assertion and malformed registration',
            Effect.gen(function* () {
              const memStore = yield* makeInMemoryAuthorityStore
              const composedLayer = Layer.mergeAll(
                SimpleWebAuthnVerifierLive,
                memStore.layer,
                WebAuthnStepUpServiceLive.pipe(
                  Layer.provide(SimpleWebAuthnVerifierLive),
                  Layer.provide(memStore.layer),
                  Layer.provide(DefaultAuthorityPolicyConfigLayer),
                ),
              )
              return yield* composedLayer.pipe(
                Layer.build,
                Effect.flatMap((services) =>
                  Effect.gen(function* () {
                    const verifier = yield* WebAuthnVerifierPort
                    const stepUp = yield* WebAuthnStepUpService
                    const authorityStore = yield* AuthorityStore
                    const challengeId =
                      WebAuthnChallengeId.make('chal_crypto_1')
                    const hwCred = {
                      credentialId: setup.credentialId,
                      publicKey: setup.cosePubKey,
                      signCount: 6,
                    }
                    const syncedCred = {
                      credentialId: setup.credentialId,
                      publicKey: setup.cosePubKey,
                      signCount: 0,
                    }

                    const validProof = yield* verifier.verifyAssertion({
                      challengeId,
                      rpId: setup.rpId,
                      expectedOrigin: setup.origin,
                      expectedDigest: setup.digest,
                      credential: hwCred,
                      rawResponseJson: setup.validJson,
                    })
                    const syncedProof = yield* verifier.verifyAssertion({
                      challengeId,
                      rpId: setup.rpId,
                      expectedOrigin: setup.origin,
                      expectedDigest: setup.digest,
                      credential: syncedCred,
                      rawResponseJson: setup.syncedZeroJson,
                    })
                    const rollbackEqualExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.rollbackEqualJson,
                      }),
                    )
                    const rollbackLowerExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.rollbackLowerJson,
                      }),
                    )
                    const rollbackZeroExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.syncedZeroJson,
                      }),
                    )
                    const wrongCredIdExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.wrongCredIdJson,
                      }),
                    )
                    const noUvExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.noUvJson,
                      }),
                    )
                    const wrongDigestExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.wrongDigestJson,
                      }),
                    )
                    const wrongOriginExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.wrongOriginJson,
                      }),
                    )
                    const wrongRpExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: setup.wrongRpJson,
                      }),
                    )
                    const malformedAssertionExit = yield* Effect.exit(
                      verifier.verifyAssertion({
                        challengeId,
                        rpId: setup.rpId,
                        expectedOrigin: setup.origin,
                        expectedDigest: setup.digest,
                        credential: hwCred,
                        rawResponseJson: '{"bad":true}',
                      }),
                    )
                    const malformedRegExit = yield* Effect.exit(
                      verifier.verifyRegistration({
                        expectedChallenge: 'chal_reg_1',
                        expectedOrigin: setup.origin,
                        expectedRpId: setup.rpId,
                        rawResponseJson: '{"bad":true}',
                      }),
                    )

                    // End-to-end WebAuthnStepUpService wiring test
                    const actorUserId = UserId.make('usr_maintainer')
                    yield* memStore.putWebAuthnCredential({
                      credentialId: setup.credentialId,
                      organizationId: setup.orgId,
                      userId: actorUserId,
                      rpId: setup.rpId,
                      publicKey: setup.cosePubKey,
                      signCount: 6,
                    })
                    yield* memStore.putWebAuthnChallenge({
                      challenge: {
                        challengeId,
                        organizationId: setup.orgId,
                        changeRequestKey: setup.crKey,
                        commandId: CommandId.make('cmd_crypto_1'),
                        actorUserId,
                        rpId: setup.rpId,
                        nonce: 'nonce_crypto_1',
                        expectedDigest: setup.digest,
                        createdAtMs: 0,
                        expiresAtMs: 60_000,
                      },
                    })
                    const recordedProof =
                      yield* stepUp.verifyAndRecordAssertion({
                        organizationId: setup.orgId,
                        actorUserId,
                        challengeId,
                        credentialId: setup.credentialId,
                        expectedOrigin: setup.origin,
                        rawResponseJson: setup.validJson,
                      })
                    const storedProof =
                      yield* authorityStore.getWebAuthnProofForChallenge({
                        organizationId: setup.orgId,
                        challengeId,
                      })

                    return {
                      validProof,
                      syncedProof,
                      recordedProof,
                      storedProof,
                      rollbackEqualReason:
                        extractWebAuthnFailure(rollbackEqualExit),
                      rollbackLowerReason:
                        extractWebAuthnFailure(rollbackLowerExit),
                      rollbackZeroReason:
                        extractWebAuthnFailure(rollbackZeroExit),
                      wrongCredIdReason:
                        extractWebAuthnFailure(wrongCredIdExit),
                      noUvReason: extractWebAuthnFailure(noUvExit),
                      wrongDigestReason:
                        extractWebAuthnFailure(wrongDigestExit),
                      wrongOriginReason:
                        extractWebAuthnFailure(wrongOriginExit),
                      wrongRpReason: extractWebAuthnFailure(wrongRpExit),
                      malformedAssertionReason: extractWebAuthnFailure(
                        malformedAssertionExit,
                      ),
                      malformedRegReason:
                        extractWebAuthnFailure(malformedRegExit),
                    }
                  }).pipe(Effect.provide(services)),
                ),
                Effect.scoped,
              )
            }),
          )

          yield* then(
            'genuine hardware and synced-passkey assertions verify and persist through WebAuthnStepUpService while all hostile or rollback cases fail closed',
            Effect.sync(() => {
              expect(results.validProof.userVerified).toBe(true)
              expect(results.validProof.credentialId).toBe(setup.credentialId)
              expect(results.validProof.signCount).toBe(7)
              expect(results.validProof.presentedDigest).toBe(setup.digest)
              expect(results.syncedProof.userVerified).toBe(true)
              expect(results.syncedProof.signCount).toBe(0)
              expect(results.storedProof).toEqual(
                Option.some(results.recordedProof),
              )
              expect(results.rollbackEqualReason).toBeDefined()
              expect(results.rollbackLowerReason).toBeDefined()
              expect(results.rollbackZeroReason).toBeDefined()
              expect(results.wrongCredIdReason).toBe('credential_id_mismatch')
              expect(results.noUvReason).toBe('assertion_verification_failed')
              expect(results.wrongDigestReason).toBe(
                'assertion_verification_failed',
              )
              expect(results.wrongOriginReason).toBe(
                'assertion_verification_failed',
              )
              expect(results.wrongRpReason).toBe(
                'assertion_verification_failed',
              )
              expect(results.malformedAssertionReason).toBe(
                'malformed_assertion_response',
              )
              expect(results.malformedRegReason).toBe(
                'malformed_registration_response',
              )
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given a fresh ECDSA P-256 keypair and CBOR fmt=none attestationObject, When WebAuthnStepUpService enrolls the passkey via verifyRegistration and then verifies an assertion signed by that same key, Then the enrolled COSE public key persists and cryptographically authorizes the assertion end-to-end',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'a fresh ECDSA P-256 keypair, CBOR attestationObject, and canonical approval digest',
            Effect.gen(function* () {
              const keyPair = yield* Effect.tryPromise({
                try: () =>
                  crypto.subtle.generateKey(
                    { name: 'ECDSA', namedCurve: 'P-256' },
                    true,
                    ['sign', 'verify'],
                  ),
                catch: () =>
                  TestCryptoError.make({ operation: 'generate_reg_key' }),
              })
              const rawPubBuf = yield* Effect.tryPromise({
                try: () => crypto.subtle.exportKey('raw', keyPair.publicKey),
                catch: () =>
                  TestCryptoError.make({ operation: 'export_reg_key' }),
              })
              const cosePubKey = encodeP256CoseKey(new Uint8Array(rawPubBuf))
              const credentialIdBytes = new TextEncoder().encode(
                'patchplane-reg-cred-01',
              )
              const credentialId = WebAuthnCredentialId.make(
                Base64Url.encode(credentialIdBytes),
              )
              const rpId = 'inbox.patchplane.dev'
              const origin = 'https://inbox.patchplane.dev'
              const orgId = OrganizationId.make('org_enroll_e2e')
              const actorUserId = UserId.make('usr_enroll_maintainer')
              const crKey = makeChangeRequestKey({
                organizationId: orgId,
                installationId: InstallationId.make('99'),
                repositoryNodeId: RepositoryNodeId.make('R_enroll'),
                pullRequestNumber: PullRequestNumber.make(12),
              })
              const regChallenge = 'reg_chal_nonce_123456'
              const approvalDigest = computeWebAuthnChallengeDigest({
                commandId: CommandId.make('cmd_enroll_1'),
                actionKind: 'requirement_approval',
                expectedDecisionVersion: 0,
                proposalVersionDigest: Sha256Hex.make(Str.repeat(64)('a')),
                actorUserId,
                changeRequestKey: crKey,
                nonce: 'nonce_enroll_assert_1',
                expiresAtMs: 60_000,
              })
              return {
                keyPair,
                cosePubKey,
                credentialIdBytes,
                credentialId,
                rpId,
                origin,
                orgId,
                actorUserId,
                crKey,
                regChallenge,
                approvalDigest,
              }
            }),
          )

          const outcome = yield* when(
            'creating registration options, enrolling via WebAuthnStepUpService, and verifying a signed assertion against the persisted public key',
            Effect.gen(function* () {
              const memStore = yield* makeInMemoryAuthorityStore
              const composedLayer = Layer.mergeAll(
                SimpleWebAuthnVerifierLive,
                memStore.layer,
                WebAuthnStepUpServiceLive.pipe(
                  Layer.provide(SimpleWebAuthnVerifierLive),
                  Layer.provide(memStore.layer),
                  Layer.provide(DefaultAuthorityPolicyConfigLayer),
                ),
              )
              return yield* composedLayer.pipe(
                Layer.build,
                Effect.flatMap((services) =>
                  Effect.gen(function* () {
                    const verifier = yield* WebAuthnVerifierPort
                    const stepUp = yield* WebAuthnStepUpService
                    const authorityStore = yield* AuthorityStore

                    const regOptions =
                      yield* verifier.createRegistrationOptions({
                        rpId: setup.rpId,
                        rpName: 'Patchplane Inbox',
                        userId: setup.actorUserId,
                        userDisplayName: 'Maintainer',
                        challenge: setup.regChallenge,
                        existingCredentialIds: [],
                      })
                    const regJson = yield* buildNoneAttestationRegistration({
                      credentialIdBytes: setup.credentialIdBytes,
                      rpId: setup.rpId,
                      origin: setup.origin,
                      challengeB64Url: regOptions.challenge,
                      cosePubKey: setup.cosePubKey,
                      signCount: 0,
                    })
                    const enrolled = yield* stepUp.enrollPasskey({
                      organizationId: setup.orgId,
                      userId: setup.actorUserId,
                      expectedChallenge: setup.regChallenge,
                      expectedOrigin: setup.origin,
                      rawResponseJson: regJson,
                    })

                    const challengeId =
                      WebAuthnChallengeId.make('chal_post_enroll_1')
                    yield* memStore.putWebAuthnChallenge({
                      challenge: {
                        challengeId,
                        organizationId: setup.orgId,
                        changeRequestKey: setup.crKey,
                        commandId: CommandId.make('cmd_enroll_1'),
                        actorUserId: setup.actorUserId,
                        rpId: setup.rpId,
                        nonce: 'nonce_enroll_assert_1',
                        expectedDigest: setup.approvalDigest,
                        createdAtMs: 0,
                        expiresAtMs: 60_000,
                      },
                    })
                    const assertOptions =
                      yield* verifier.createAssertionOptions({
                        rpId: setup.rpId,
                        challengeDigest: setup.approvalDigest,
                        allowedCredentialIds: [enrolled.credentialId],
                        timeoutMs: 60_000,
                      })
                    const assertJson = yield* buildSignedWebAuthnAssertion({
                      credentialId: String(enrolled.credentialId),
                      rpId: setup.rpId,
                      origin: setup.origin,
                      challengeB64Url: assertOptions.challenge,
                      signCount: 1,
                      userVerified: true,
                      privateKey: setup.keyPair.privateKey,
                    })
                    const proof = yield* stepUp.verifyAndRecordAssertion({
                      organizationId: setup.orgId,
                      actorUserId: setup.actorUserId,
                      challengeId,
                      credentialId: enrolled.credentialId,
                      expectedOrigin: setup.origin,
                      rawResponseJson: assertJson,
                    })
                    const storedCred =
                      yield* authorityStore.getWebAuthnCredential({
                        organizationId: setup.orgId,
                        userId: setup.actorUserId,
                        credentialId: enrolled.credentialId,
                      })
                    const storedProof =
                      yield* authorityStore.getWebAuthnProofForChallenge({
                        organizationId: setup.orgId,
                        challengeId,
                      })
                    return { enrolled, proof, storedCred, storedProof }
                  }).pipe(Effect.provide(services)),
                ),
                Effect.scoped,
              )
            }),
          )

          yield* then(
            'the enrolled passkey matches the original credential ID and COSE public key and cryptographically produces and persists the verified assertion proof',
            Effect.sync(() => {
              expect(outcome.enrolled.credentialId).toBe(setup.credentialId)
              expect(outcome.enrolled.publicKey).toEqual(setup.cosePubKey)
              expect(Option.isSome(outcome.storedCred)).toBe(true)
              expect(outcome.proof.credentialId).toBe(setup.credentialId)
              expect(outcome.proof.userVerified).toBe(true)
              expect(outcome.proof.signCount).toBe(1)
              expect(outcome.proof.presentedDigest).toBe(setup.approvalDigest)
              expect(outcome.storedProof).toEqual(Option.some(outcome.proof))
            }),
          )
        }),
      ),
  )
})
