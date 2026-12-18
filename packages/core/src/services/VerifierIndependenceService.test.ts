import { describe, expect, layer } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { runEffectScenario } from '@patchplane/testing'
import { sha256Hex } from '@patchplane/domain/authority'
import {
  type BudgetPolicy,
  DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  DEFAULT_ORG_BUDGET_WINDOW_MS,
} from '@patchplane/domain/budget'
import {
  CheckIntentId,
  CommitSha,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  UserId,
} from '@patchplane/domain/ids'
import {
  type AdaptedCheckBinding,
  type ExtensionManifestRef,
  type Phase1CheckIntent,
} from '@patchplane/domain/verifier'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import { makeInMemoryVerifierLedgerStore } from '../testing/InMemoryVerifierLedgerStore.ts'
import {
  resolveTrustedExtensionPin,
  validateTrustedArchiveEntries,
} from './ArchiveAndExtensionGuard.ts'
import { initializeChangeRequestBudget } from './BudgetLedgerService.ts'
import {
  freezePhase1CheckIntents,
  judgeExecutionFromSupervisor,
  recordDerivedCheckChallenge,
  validateAndSealAdaptedCheckSet,
} from './VerifierIndependenceService.ts'

const ORG_ID = OrganizationId.make('org_verifier')
const INSTALL_ID = InstallationId.make('1001')
const CR_KEY = makeChangeRequestKey({
  organizationId: ORG_ID,
  installationId: INSTALL_ID,
  repositoryNodeId: RepositoryNodeId.make('R_verifier'),
  pullRequestNumber: PullRequestNumber.make(42),
})
const BASE_SHA = CommitSha.make('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const CANDIDATE_SHA_1 = CommitSha.make(
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
)
const CANDIDATE_SHA_2 = CommitSha.make(
  'cccccccccccccccccccccccccccccccccccccccc',
)
const DEFAULT_BRANCH_SHA = CommitSha.make(
  'dddddddddddddddddddddddddddddddddddddddd',
)

const DEFAULT_POLICY: BudgetPolicy = {
  changeRequestCapMicroCents: 1_000,
  organizationRollingCapMicroCents: 2_500,
  installationRollingCapMicroCents: 2_000,
  rollingWindowMs: DEFAULT_ORG_BUDGET_WINDOW_MS,
  maxActiveExecutionMs: DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  maxChallengeRounds: 1,
  requireApprovalForForkPr: true,
  requireApprovalForFirstTimeContributor: true,
}

const sampleOracle = {
  oracleId: 'oracle_exact_offset',
  kind: 'equals' as const,
  expectedValueDigest: sha256Hex('+05:00'),
  isNegativeControl: false,
}

const sampleNegativeOracle = {
  oracleId: 'oracle_negative_control',
  kind: 'not_contains' as const,
  expectedValueDigest: sha256Hex('NaN'),
  isNegativeControl: true,
}

const sampleIntent: Phase1CheckIntent = {
  intentId: CheckIntentId.make('intent_timezone_import'),
  requirementVersion: 1,
  title: 'Verify +05:00 offset persists after offline restart',
  oracles: [sampleOracle, sampleNegativeOracle],
  isRegressionCheck: true,
}

const sampleBinding: AdaptedCheckBinding = {
  intentId: sampleIntent.intentId,
  targetPath: 'tests/timezone.test.ts',
  entrypoint: 'testTimezoneOffset',
  preservedOracles: [sampleOracle, sampleNegativeOracle],
  sourceCodeDigest: sha256Hex('adapted-test-source-v1'),
}

const extractTaggedReason = <A, E extends { readonly _tag: string }>(
  exit: Exit.Exit<A, E>,
  expectedTag: string,
): string | undefined => {
  if (Exit.isSuccess(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (
    Result.isSuccess(found) &&
    found.success._tag === expectedTag &&
    'reason' in found.success &&
    typeof found.success.reason === 'string'
  ) {
    return found.success.reason
  }
  return undefined
}

const SafePathSegmentSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9_-]{1,12}$/),
)
const PositiveFileSizeSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 4096 }),
)
const HostileKindSchema = Schema.Literals([
  'symlink',
  'hardlink',
  'fifo',
  'character_device',
  'block_device',
])
const HostilePathKindSchema = Schema.Literals([
  'absolute_unix',
  'drive_relative',
  'traversal',
  'git_upper',
  'nul_byte',
])

describe('Phase 2A Verifier Independence, Extension Pinning & Archive Guard (ADR 0012)', () => {
  layer(SecureRandom.layerWebCrypto)((it) => {
    it.effect.prop(
      'validateTrustedArchiveEntries accepts clean relative archives and rejects generated hostile entry kinds, hostile paths, directory bombs, and byte-cap violations',
      [
        SafePathSegmentSchema,
        PositiveFileSizeSchema,
        HostileKindSchema,
        HostilePathKindSchema,
      ],
      ([segment, fileSize, hostileKind, hostilePathKind]) =>
        Effect.gen(function* () {
          const clean = yield* validateTrustedArchiveEntries({
            commitSha: CANDIDATE_SHA_1,
            tarballSha256: sha256Hex(`clean-${segment}`),
            entries: [
              { path: `src/${segment}`, kind: 'directory', byteSize: 0 },
              {
                path: `src/${segment}/index.ts`,
                kind: 'file',
                byteSize: fileSize,
              },
            ],
          })
          expect(clean.fileCount).toBe(1)
          expect(clean.totalBytes).toBe(fileSize)

          const kindExit = yield* Effect.exit(
            validateTrustedArchiveEntries({
              commitSha: CANDIDATE_SHA_1,
              tarballSha256: sha256Hex('kind-fail'),
              entries: [
                {
                  path: `src/${segment}/bad`,
                  kind: hostileKind,
                  byteSize: 0,
                },
              ],
            }),
          )
          expect(
            extractTaggedReason(kindExit, 'ArchiveSecurityViolationError'),
          ).toBeDefined()

          const hostilePath = Match.value(hostilePathKind).pipe(
            Match.when('absolute_unix', () => `/${segment}/etc/passwd`),
            Match.when('drive_relative', () => `C:${segment}/escape.txt`),
            Match.when('traversal', () => `src/${segment}/../../escape.txt`),
            Match.when('git_upper', () => `.GIT/${segment}/config`),
            Match.when('nul_byte', () => `src/${segment}\u0000.ts`),
            Match.exhaustive,
          )

          const pathExit = yield* Effect.exit(
            validateTrustedArchiveEntries({
              commitSha: CANDIDATE_SHA_1,
              tarballSha256: sha256Hex('path-fail'),
              entries: [
                { path: hostilePath, kind: 'file', byteSize: fileSize },
              ],
            }),
          )
          expect(
            extractTaggedReason(pathExit, 'ArchiveSecurityViolationError'),
          ).toBeDefined()

          const dirBombExit = yield* Effect.exit(
            validateTrustedArchiveEntries({
              commitSha: CANDIDATE_SHA_1,
              tarballSha256: sha256Hex('dir-bomb'),
              entries: [
                { path: `d1/${segment}`, kind: 'directory', byteSize: 0 },
                { path: `d2/${segment}`, kind: 'directory', byteSize: 0 },
                { path: `d3/${segment}`, kind: 'directory', byteSize: 0 },
              ],
              limits: { maxFiles: 2, maxTotalBytes: 10_000 },
            }),
          )
          expect(
            extractTaggedReason(dirBombExit, 'ArchiveSecurityViolationError'),
          ).toBe('file_count_exceeded')

          const byteCapExit = yield* Effect.exit(
            validateTrustedArchiveEntries({
              commitSha: CANDIDATE_SHA_1,
              tarballSha256: sha256Hex('byte-cap'),
              entries: [
                {
                  path: `src/${segment}.bin`,
                  kind: 'file',
                  byteSize: fileSize,
                },
              ],
              limits: { maxFiles: 10, maxTotalBytes: fileSize - 1 },
            }),
          )
          expect(
            extractTaggedReason(byteCapExit, 'ArchiveSecurityViolationError'),
          ).toBe('total_bytes_exceeded')
        }),
    )

    it.effect(
      'Given default-branch, merge-base, and revoked extension manifests plus an unapproved PR-head edit, When resolving the extension pin, Then default branch wins, revocations never resurrect merge-base, and unapproved PR-head edits fail with exact error reasons',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const manifests = yield* given(
              'default-branch and merge-base extension manifests with differing commits',
              Effect.succeed({
                defaultBranch: {
                  extensionPath: '.patchplane/checks.json',
                  sourceOrigin: 'default_branch' as const,
                  sourceCommitSha: DEFAULT_BRANCH_SHA,
                  contentSha256: sha256Hex('default-branch-config'),
                } satisfies ExtensionManifestRef,
                mergeBase: {
                  extensionPath: '.patchplane/checks.json',
                  sourceOrigin: 'merge_base' as const,
                  sourceCommitSha: BASE_SHA,
                  contentSha256: sha256Hex('merge-base-config'),
                } satisfies ExtensionManifestRef,
              }),
            )

            const outcomes = yield* when(
              'resolving default-branch precedence, default-branch revocation, unapproved PR-head edits, invalid paths, and SHA mismatches',
              Effect.gen(function* () {
                const resolvedDefault = yield* resolveTrustedExtensionPin({
                  extensionPath: '.patchplane/checks.json',
                  defaultBranchManifest: manifests.defaultBranch,
                  mergeBaseManifest: manifests.mergeBase,
                  prHeadModifiedExtension: false,
                  prHeadModificationApprovedViaWebAuthn: false,
                })
                const revokedOnDefault = yield* Effect.exit(
                  resolveTrustedExtensionPin({
                    extensionPath: '.patchplane/checks.json',
                    defaultBranchRevoked: true,
                    mergeBaseManifest: manifests.mergeBase,
                    prHeadModifiedExtension: false,
                    prHeadModificationApprovedViaWebAuthn: false,
                  }),
                )
                const prHeadRejected = yield* Effect.exit(
                  resolveTrustedExtensionPin({
                    extensionPath: '.patchplane/checks.json',
                    defaultBranchManifest: manifests.defaultBranch,
                    mergeBaseManifest: manifests.mergeBase,
                    prHeadModifiedExtension: true,
                    prHeadModificationApprovedViaWebAuthn: false,
                  }),
                )
                const shaMismatchRejected = yield* Effect.exit(
                  resolveTrustedExtensionPin({
                    extensionPath: '.patchplane/checks.json',
                    defaultBranchManifest: manifests.defaultBranch,
                    expectedPinnedSha: BASE_SHA,
                    prHeadModifiedExtension: false,
                    prHeadModificationApprovedViaWebAuthn: false,
                  }),
                )
                const nonPatchplanePath = yield* Effect.exit(
                  resolveTrustedExtensionPin({
                    extensionPath: 'scripts/evil.sh',
                    defaultBranchManifest: manifests.defaultBranch,
                    prHeadModifiedExtension: false,
                    prHeadModificationApprovedViaWebAuthn: false,
                  }),
                )
                return {
                  resolvedDefault,
                  revokedOnDefault,
                  prHeadRejected,
                  shaMismatchRejected,
                  nonPatchplanePath,
                }
              }),
            )

            yield* then(
              'default branch wins over merge-base, revocation blocks merge-base fallback, and every invalid resolution fails with its exact ExtensionResolutionError reason',
              Effect.sync(() => {
                expect(
                  outcomes.resolvedDefault.activeManifest.sourceOrigin,
                ).toBe('default_branch')
                expect(
                  outcomes.resolvedDefault.activeManifest.sourceCommitSha,
                ).toBe(DEFAULT_BRANCH_SHA)
                expect(
                  extractTaggedReason(
                    outcomes.revokedOnDefault,
                    'ExtensionResolutionError',
                  ),
                ).toBe('extension_revoked_on_default_branch')
                expect(
                  extractTaggedReason(
                    outcomes.prHeadRejected,
                    'ExtensionResolutionError',
                  ),
                ).toBe('pr_head_extension_forbidden')
                expect(
                  extractTaggedReason(
                    outcomes.shaMismatchRejected,
                    'ExtensionResolutionError',
                  ),
                ).toBe('pinned_sha_mismatch')
                expect(
                  extractTaggedReason(
                    outcomes.nonPatchplanePath,
                    'ExtensionResolutionError',
                  ),
                ).toBe('invalid_extension_path')
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given frozen Phase-1 check intents, When Phase-2 weakens or duplicates bindings, traverses targetPath, or seals baseline vs challenged regenerations, Then tampered bindings fail with exact reasons, implementation-only pushes reuse the baseline digest, and challenged regenerations produce a distinct check set',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const env = yield* given(
              'a clean Phase-1 frozen intent set and an in-memory verifier ledger',
              Effect.gen(function* () {
                const mem = yield* makeInMemoryVerifierLedgerStore
                const contaminatedExit = yield* Effect.exit(
                  freezePhase1CheckIntents({
                    requirementVersion: 1,
                    baseSha: BASE_SHA,
                    intents: [sampleIntent],
                    sawCandidateDiff: true,
                    sawGitHistory: false,
                    sawAgentTranscript: false,
                    sawPrNarrative: false,
                  }),
                )
                const frozenSet = yield* freezePhase1CheckIntents({
                  requirementVersion: 1,
                  baseSha: BASE_SHA,
                  intents: [sampleIntent],
                  sawCandidateDiff: false,
                  sawGitHistory: false,
                  sawAgentTranscript: false,
                  sawPrNarrative: false,
                })
                return { mem, contaminatedExit, frozenSet }
              }),
            )

            const results = yield* when(
              'Phase-2 tests oracle weakening, duplicate intentId bypass, targetPath traversal, baseline seal, implementation-only reuse, and challenged regeneration',
              Effect.gen(function* () {
                const weakenedExit = yield* Effect.exit(
                  validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_1,
                    candidateTarballSha256: sha256Hex('tarball-c1'),
                    frozenSet: env.frozenSet,
                    adaptedBindings: [
                      {
                        ...sampleBinding,
                        preservedOracles: [sampleOracle],
                      },
                    ],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                  }),
                )

                const duplicateIntentExit = yield* Effect.exit(
                  validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_1,
                    candidateTarballSha256: sha256Hex('tarball-c1'),
                    frozenSet: env.frozenSet,
                    adaptedBindings: [
                      {
                        ...sampleBinding,
                        preservedOracles: [sampleOracle],
                      },
                      sampleBinding,
                    ],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                  }),
                )

                const traversalPathExit = yield* Effect.exit(
                  validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_1,
                    candidateTarballSha256: sha256Hex('tarball-c1'),
                    frozenSet: env.frozenSet,
                    adaptedBindings: [
                      {
                        ...sampleBinding,
                        targetPath: '../outside/evil.test.ts',
                      },
                    ],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                  }),
                )

                const firstSeal = yield* validateAndSealAdaptedCheckSet({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  candidateSha: CANDIDATE_SHA_1,
                  candidateTarballSha256: sha256Hex('tarball-c1'),
                  frozenSet: env.frozenSet,
                  adaptedBindings: [sampleBinding],
                  phase2SawGitHistory: false,
                  phase2SawPrNarrative: false,
                })

                const reusedOnPush = yield* validateAndSealAdaptedCheckSet({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  candidateSha: CANDIDATE_SHA_2,
                  candidateTarballSha256: sha256Hex('tarball-c2'),
                  frozenSet: env.frozenSet,
                  adaptedBindings: [sampleBinding],
                  phase2SawGitHistory: false,
                  phase2SawPrNarrative: false,
                })

                const regeneratedAfterChallenge =
                  yield* validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_2,
                    candidateTarballSha256: sha256Hex('tarball-c2'),
                    frozenSet: env.frozenSet,
                    adaptedBindings: [
                      {
                        ...sampleBinding,
                        targetPath: 'tests/timezone-v2.test.ts',
                        sourceCodeDigest: sha256Hex('adapted-test-source-v2'),
                      },
                    ],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                    challengeParentDigest: firstSeal.checkSet.digest,
                    challengeReason: 'Updated brittle selector path',
                  })

                return {
                  weakenedExit,
                  duplicateIntentExit,
                  traversalPathExit,
                  firstSeal,
                  reusedOnPush,
                  regeneratedAfterChallenge,
                }
              }).pipe(
                Effect.provideService(VerifierLedgerStore, env.mem.store),
              ),
            )

            yield* then(
              'every integrity attack fails with its exact OracleIntegrityViolationError reason, implementation-only push reuses the baseline set, and challenge regeneration persists a distinct digest',
              Effect.sync(() => {
                expect(
                  extractTaggedReason(
                    env.contaminatedExit,
                    'OracleIntegrityViolationError',
                  ),
                ).toBe('phase1_contaminated_with_candidate_input')
                expect(
                  extractTaggedReason(
                    results.weakenedExit,
                    'OracleIntegrityViolationError',
                  ),
                ).toBe('oracle_weakened_or_removed')
                expect(
                  extractTaggedReason(
                    results.duplicateIntentExit,
                    'OracleIntegrityViolationError',
                  ),
                ).toBe('duplicate_check_intent')
                expect(
                  extractTaggedReason(
                    results.traversalPathExit,
                    'OracleIntegrityViolationError',
                  ),
                ).toBe('invalid_adapted_target_path')
                expect(results.firstSeal.reusedExisting).toBe(false)
                expect(results.reusedOnPush.reusedExisting).toBe(true)
                expect(results.reusedOnPush.checkSet.digest).toBe(
                  results.firstSeal.checkSet.digest,
                )
                expect(results.regeneratedAfterChallenge.reusedExisting).toBe(
                  false,
                )
                expect(
                  results.regeneratedAfterChallenge.checkSet.digest,
                ).not.toBe(results.firstSeal.checkSet.digest)
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given supervisor execution results and Derived Check Challenges, When canaries pass or error, regression baseOutcome is missing or flaky, or challenge caps/anti-laundering are tested, Then tampered/incomplete/failed outcomes and challenge round caps enforce every ADR 0012 invariant',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const mem = yield* given(
              'an initialized verifier store with baseline and regenerated check sets (maxChallengeRounds=1)',
              Effect.gen(function* () {
                const storeHandle = yield* makeInMemoryVerifierLedgerStore
                return yield* Effect.gen(function* () {
                  const frozenSet = yield* freezePhase1CheckIntents({
                    requirementVersion: 1,
                    baseSha: BASE_SHA,
                    intents: [sampleIntent],
                    sawCandidateDiff: false,
                    sawGitHistory: false,
                    sawAgentTranscript: false,
                    sawPrNarrative: false,
                  })
                  const baseline = yield* validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_1,
                    candidateTarballSha256: sha256Hex('tarball-c1'),
                    frozenSet,
                    adaptedBindings: [sampleBinding],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                  })
                  const regen1 = yield* validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_2,
                    candidateTarballSha256: sha256Hex('tarball-c2'),
                    frozenSet,
                    adaptedBindings: [
                      {
                        ...sampleBinding,
                        sourceCodeDigest: sha256Hex('regen-src-1'),
                      },
                    ],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                    challengeParentDigest: baseline.checkSet.digest,
                    challengeReason: 'Selector fix 1',
                  })
                  const regen2 = yield* validateAndSealAdaptedCheckSet({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    candidateSha: CANDIDATE_SHA_2,
                    candidateTarballSha256: sha256Hex('tarball-c2'),
                    frozenSet,
                    adaptedBindings: [
                      {
                        ...sampleBinding,
                        sourceCodeDigest: sha256Hex('regen-src-2'),
                      },
                    ],
                    phase2SawGitHistory: false,
                    phase2SawPrNarrative: false,
                    challengeParentDigest: regen1.checkSet.digest,
                    challengeReason: 'Selector fix 2',
                  })
                  return { storeHandle, baseline, regen1, regen2 }
                }).pipe(
                  Effect.provideService(VerifierLedgerStore, storeHandle.store),
                )
              }),
            )

            const outcomes = yield* when(
              'judging canary pass, canary error, missing baseOutcome, flaky regression, and clean regression, plus testing fail-closed challenge without budget, anti-laundering, and round cap',
              Effect.gen(function* () {
                const tampered = yield* judgeExecutionFromSupervisor({
                  checkResults: [
                    {
                      intentId: sampleIntent.intentId,
                      observedOutcome: 'pass',
                      baseOutcome: 'fail',
                      isRegressionCheck: true,
                      artifactDigests: [],
                    },
                  ],
                  canaryResults: [
                    {
                      canaryId: 'canary_must_fail',
                      expectedOutcome: 'fail',
                      observedOutcome: 'pass',
                    },
                  ],
                })

                const erroredCanary = yield* judgeExecutionFromSupervisor({
                  checkResults: [
                    {
                      intentId: sampleIntent.intentId,
                      observedOutcome: 'pass',
                      baseOutcome: 'fail',
                      isRegressionCheck: true,
                      artifactDigests: [],
                    },
                  ],
                  canaryResults: [
                    {
                      canaryId: 'canary_must_fail',
                      expectedOutcome: 'fail',
                      observedOutcome: 'error',
                    },
                  ],
                })

                const missingBase = yield* judgeExecutionFromSupervisor({
                  checkResults: [
                    {
                      intentId: sampleIntent.intentId,
                      observedOutcome: 'pass',
                      isRegressionCheck: true,
                      artifactDigests: [],
                    },
                  ],
                  canaryResults: [
                    {
                      canaryId: 'canary_must_fail',
                      expectedOutcome: 'fail',
                      observedOutcome: 'fail',
                    },
                  ],
                })

                const flakyRegression = yield* judgeExecutionFromSupervisor({
                  checkResults: [
                    {
                      intentId: sampleIntent.intentId,
                      observedOutcome: 'pass',
                      baseOutcome: 'fail',
                      isRegressionCheck: true,
                      flakyFailures: 1,
                      artifactDigests: [],
                    },
                  ],
                  canaryResults: [
                    {
                      canaryId: 'canary_must_fail',
                      expectedOutcome: 'fail',
                      observedOutcome: 'fail',
                    },
                  ],
                })

                const demonstrated = yield* judgeExecutionFromSupervisor({
                  checkResults: [
                    {
                      intentId: sampleIntent.intentId,
                      observedOutcome: 'pass',
                      baseOutcome: 'fail',
                      isRegressionCheck: true,
                      artifactDigests: [],
                    },
                  ],
                  canaryResults: [
                    {
                      canaryId: 'canary_must_fail',
                      expectedOutcome: 'fail',
                      observedOutcome: 'fail',
                    },
                  ],
                })

                // Fail closed before budget initialization
                const noBudgetChallengeExit = yield* Effect.exit(
                  recordDerivedCheckChallenge({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    priorCheckSetDigest: mem.baseline.checkSet.digest,
                    priorOutcome: 'failed',
                    reason: 'Fix selector',
                    regeneratedCheckSetDigest: mem.regen1.checkSet.digest,
                    isRegressionCheck: true,
                    regeneratedBaseOutcome: 'fail',
                    challengedByUserId: UserId.make('usr_maintainer'),
                  }),
                )

                yield* initializeChangeRequestBudget({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  changeRequestKey: CR_KEY,
                  prTrustOrigin: 'same_repo_member',
                  policy: DEFAULT_POLICY,
                })

                const emptyReasonExit = yield* Effect.exit(
                  recordDerivedCheckChallenge({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    priorCheckSetDigest: mem.baseline.checkSet.digest,
                    priorOutcome: 'failed',
                    reason: '   ',
                    regeneratedCheckSetDigest: mem.regen1.checkSet.digest,
                    isRegressionCheck: true,
                    regeneratedBaseOutcome: 'fail',
                    challengedByUserId: UserId.make('usr_maintainer'),
                  }),
                )

                const launderedExit = yield* Effect.exit(
                  recordDerivedCheckChallenge({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    priorCheckSetDigest: mem.baseline.checkSet.digest,
                    priorOutcome: 'failed',
                    reason: 'Tightened assertion selector',
                    regeneratedCheckSetDigest: mem.regen1.checkSet.digest,
                    isRegressionCheck: true,
                    regeneratedBaseOutcome: 'pass',
                    challengedByUserId: UserId.make('usr_maintainer'),
                  }),
                )

                const validChallenge = yield* recordDerivedCheckChallenge({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  priorCheckSetDigest: mem.baseline.checkSet.digest,
                  priorOutcome: 'failed',
                  reason: 'Original selector targeted deprecated DOM attribute',
                  regeneratedCheckSetDigest: mem.regen1.checkSet.digest,
                  isRegressionCheck: true,
                  regeneratedBaseOutcome: 'fail',
                  challengedByUserId: UserId.make('usr_maintainer'),
                })

                const capExceededExit = yield* Effect.exit(
                  recordDerivedCheckChallenge({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    priorCheckSetDigest: mem.regen1.checkSet.digest,
                    priorOutcome: 'failed',
                    reason: 'Second challenge exceeds maxChallengeRounds=1',
                    regeneratedCheckSetDigest: mem.regen2.checkSet.digest,
                    isRegressionCheck: true,
                    regeneratedBaseOutcome: 'fail',
                    challengedByUserId: UserId.make('usr_maintainer'),
                  }),
                )

                return {
                  tampered,
                  erroredCanary,
                  missingBase,
                  flakyRegression,
                  demonstrated,
                  noBudgetChallengeExit,
                  emptyReasonExit,
                  launderedExit,
                  validChallenge,
                  capExceededExit,
                }
              }).pipe(
                Effect.provideService(
                  VerifierLedgerStore,
                  mem.storeHandle.store,
                ),
              ),
            )

            yield* then(
              'canary pass forces tampered, canary error / missing base / flaky checks stay incomplete, clean regression demonstrates, and challenge guardrails fail with exact reasons',
              Effect.sync(() => {
                expect(outcomes.tampered.outcome).toBe('tampered')
                expect(outcomes.tampered.tamperDetected).toBe(true)
                expect(outcomes.erroredCanary.outcome).toBe('incomplete')
                expect(outcomes.missingBase.outcome).toBe('incomplete')
                expect(outcomes.flakyRegression.outcome).toBe('incomplete')
                expect(outcomes.flakyRegression.flakyCheckCount).toBe(1)
                expect(outcomes.demonstrated.outcome).toBe('passed')
                expect(outcomes.demonstrated.regressionClassification).toBe(
                  'demonstrated',
                )
                expect(outcomes.demonstrated.assuranceClass).toBe(
                  'executed_in_candidate_controlled_runtime',
                )
                expect(
                  extractTaggedReason(
                    outcomes.noBudgetChallengeExit,
                    'BudgetDeniedError',
                  ),
                ).toBe('budget_not_initialized')
                expect(
                  extractTaggedReason(
                    outcomes.emptyReasonExit,
                    'ChallengeValidationError',
                  ),
                ).toBe('empty_challenge_reason')
                expect(
                  extractTaggedReason(
                    outcomes.launderedExit,
                    'ChallengeValidationError',
                  ),
                ).toBe('regression_check_passes_on_base')
                expect(outcomes.validChallenge.priorCheckSetDigest).toBe(
                  mem.baseline.checkSet.digest,
                )
                expect(
                  extractTaggedReason(
                    outcomes.capExceededExit,
                    'BudgetDeniedError',
                  ),
                ).toBe('challenge_round_cap_exceeded')
              }),
            )
          }),
        ),
    )
  })
})
