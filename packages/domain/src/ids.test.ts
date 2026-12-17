import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { sha256Hex } from './authority.ts'
import {
  ChangeRequestKey,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  parseChangeRequestKey,
  PullRequestNumber,
  RepositoryNodeId,
  Sha256Hex,
} from './ids.ts'

const decodeChangeRequestKey = Schema.decodeUnknownEffect(ChangeRequestKey)
const decodeSha256 = Schema.decodeUnknownEffect(Sha256Hex)

const ValidSegment = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,24}$/),
)
const ValidDigits = Schema.String.check(Schema.isPattern(/^[0-9]{1,12}$/))
const ValidPrNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }),
)
const ValidSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const UppercaseHexChar = Schema.String.check(Schema.isPattern(/^[A-F]$/))
const ShortInvalidSha = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{1,63}$/),
)

describe('Phase 0 Domain Identity Properties (ADR 0011 / S-14)', () => {
  it.effect.prop(
    'makeChangeRequestKey round-trips losslessly through ChangeRequestKey for all valid immutable coordinates and rejects mutable slug keys and int32 overflow PR numbers',
    {
      orgRaw: ValidSegment,
      installRaw: ValidDigits,
      repoNodeRaw: ValidSegment,
      prNum: ValidPrNumber,
      mutableOwner: ValidSegment,
      mutableRepo: ValidSegment,
    },
    ({ orgRaw, installRaw, repoNodeRaw, prNum, mutableOwner, mutableRepo }) =>
      Effect.gen(function* () {
        const key = makeChangeRequestKey({
          organizationId: OrganizationId.make(orgRaw),
          installationId: InstallationId.make(installRaw),
          repositoryNodeId: RepositoryNodeId.make(repoNodeRaw),
          pullRequestNumber: PullRequestNumber.make(prNum),
        })

        expect(String(key)).toBe(
          `${orgRaw}:${installRaw}:${repoNodeRaw}:${prNum}`,
        )

        const decoded = yield* decodeChangeRequestKey(key)
        expect(decoded).toBe(key)

        const parsed = parseChangeRequestKey(key)
        expect(Option.isSome(parsed)).toBe(true)
        if (Option.isSome(parsed)) {
          expect(parsed.value.organizationId).toBe(orgRaw)
          expect(parsed.value.installationId).toBe(installRaw)
          expect(parsed.value.repositoryNodeId).toBe(repoNodeRaw)
          expect(parsed.value.pullRequestNumber).toBe(prNum)
        }

        const overflowKey = `${orgRaw}:${installRaw}:${repoNodeRaw}:2147483648`
        expect(Option.isNone(parseChangeRequestKey(overflowKey))).toBe(true)

        const hugeKey = `${orgRaw}:${installRaw}:${repoNodeRaw}:99999999999999999999999`
        expect(Option.isNone(parseChangeRequestKey(hugeKey))).toBe(true)

        const mutableSlug = `${mutableOwner}/${mutableRepo}#${prNum}`
        const rejected = yield* Effect.exit(decodeChangeRequestKey(mutableSlug))
        expect(Exit.isFailure(rejected)).toBe(true)
      }),
  )

  it.effect.prop(
    'Sha256Hex accepts every 64-character lowercase hex digest, rejects uppercase or wrong-length digests, and sha256Hex matches RFC 6234 vectors',
    {
      validDigest: ValidSha256,
      shortDigest: ShortInvalidSha,
      upperChar: UppercaseHexChar,
      payload: ValidSegment,
    },
    ({ validDigest, shortDigest, upperChar, payload }) =>
      Effect.gen(function* () {
        const decoded = yield* decodeSha256(validDigest)
        expect(decoded).toBe(validDigest)

        const shortExit = yield* Effect.exit(decodeSha256(shortDigest))
        expect(Exit.isFailure(shortExit)).toBe(true)

        const upperDigest = `${upperChar}${Str.slice(1)(validDigest)}`
        const upperExit = yield* Effect.exit(decodeSha256(upperDigest))
        expect(Exit.isFailure(upperExit)).toBe(true)

        expect(sha256Hex('')).toBe(
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        )
        expect(sha256Hex('abc')).toBe(
          'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        )
        const hashed = sha256Hex(payload)
        expect(hashed).toBe(sha256Hex(payload))
        expect(hashed).not.toBe(sha256Hex(`${payload}!`))
      }),
  )
})
