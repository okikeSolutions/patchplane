import { describe, expect, layer } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { runEffectScenario } from '@patchplane/testing'
import { sha256Hex } from '@patchplane/domain/authority'
import {
  ArtifactId,
  AttemptId,
  ChallengeId,
  CommitSha,
  InstallationId,
  makeChangeRequestKey,
  OrganizationId,
  PatchReportId,
  PullRequestNumber,
  RepositoryNodeId,
  UserId,
} from '@patchplane/domain/ids'
import type { ReportArtifactRef } from '@patchplane/domain/report'
import type {
  InformationFlowManifest,
  JudgedVerificationResult,
} from '@patchplane/domain/verifier'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import { makeInMemoryVerifierLedgerStore } from '../testing/InMemoryVerifierLedgerStore.ts'
import {
  projectAndPersistPatchReport,
  projectPatchReportPure,
  publishPatchReportFenced,
  reprojectReportOnArtifactExpiry,
} from './PatchReportProjector.ts'

const ORG_ID = OrganizationId.make('org_report')
const CR_KEY = makeChangeRequestKey({
  organizationId: ORG_ID,
  installationId: InstallationId.make('3003'),
  repositoryNodeId: RepositoryNodeId.make('R_report'),
  pullRequestNumber: PullRequestNumber.make(19),
})
const BASE_SHA = CommitSha.make('1111111111111111111111111111111111111111')
const HEAD_SHA = CommitSha.make('2222222222222222222222222222222222222222')
const TARBALL_SHA = sha256Hex('tarball-head')
const FROZEN_DIGEST = sha256Hex('frozen-intent')
const DERIVED_DIGEST = sha256Hex('derived-check-set')

const sampleInfoFlow: InformationFlowManifest = {
  phase1SawCandidateDiff: false,
  phase1SawGitHistory: false,
  phase1SawAgentTranscript: false,
  phase1SawPrNarrative: false,
  phase2SawGitHistory: false,
  phase2SawPrNarrative: false,
  approvedRequirementVersion: 1,
  baseSha: BASE_SHA,
  candidateSha: HEAD_SHA,
  candidateTarballSha256: TARBALL_SHA,
  frozenIntentDigest: FROZEN_DIGEST,
  derivedCheckSetDigest: DERIVED_DIGEST,
  executionSupervisorChannel: true,
}

const sampleJudged: JudgedVerificationResult = {
  outcome: 'passed',
  assuranceClass: 'executed_in_candidate_controlled_runtime',
  tamperDetected: false,
  flakyCheckCount: 0,
  regressionClassification: 'demonstrated',
  checkResults: [],
  canaryResults: [
    {
      canaryId: 'canary_1',
      expectedOutcome: 'fail',
      observedOutcome: 'fail',
    },
  ],
}

const extractFailure = <A, E extends { readonly _tag: string }>(
  exit: Exit.Exit<A, E>,
): E | undefined => {
  if (Exit.isSuccess(exit)) {
    return undefined
  }
  const found = Cause.findError(exit.cause)
  if (Result.isSuccess(found)) {
    return found.success
  }
  return undefined
}

const CleanTitleSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9 _.-]{2,24}$/),
)
const WaivedCountSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 3 }),
)

describe('Phase 2A Deterministic Patch Report Projection & Publication Fencing (ADR 0012 §4)', () => {
  layer(SecureRandom.layerWebCrypto)((it) => {
    it.effect.prop(
      'projectPatchReportPure is deterministic across reportIds, neutralizes hostile text in titles/artifacts/lineage, rejects mismatched informationFlow, and never lets waivers pass or demonstrate regressions',
      [CleanTitleSchema, WaivedCountSchema],
      ([cleanTitle, waivedCount]) =>
        Effect.gen(function* () {
          const baseInput = {
            reportVersion: 1,
            organizationId: ORG_ID,
            changeRequestKey: CR_KEY,
            attemptId: AttemptId.make('att_det_1'),
            attemptGeneration: 1,
            headSha: HEAD_SHA,
            tarballSha256: TARBALL_SHA,
            judged: sampleJudged,
            waivedRequirementsCount: waivedCount,
            derivedCheckSetDigest: DERIVED_DIGEST,
            informationFlow: sampleInfoFlow,
            challengeLineage: [
              {
                challengeId: ChallengeId.make('chl_1'),
                priorCheckSetDigest: sha256Hex('prior'),
                priorOutcome: 'failed' as const,
                reason: `\u202E\u009B31mReason\r${cleanTitle}`,
                regeneratedCheckSetDigest: DERIVED_DIGEST,
                challengedByUserId: UserId.make('usr_1'),
                challengedAtMs: 1_700_000_000_000,
              },
            ],
            artifacts: [
              {
                artifactId: ArtifactId.make('art_1'),
                label: `\u202Elog-${cleanTitle}\r.txt`,
                sha256: sha256Hex('bytes'),
                byteSize: 128,
                availability: 'available' as const,
                assuranceClass:
                  'executed_in_candidate_controlled_runtime' as const,
                producerAttribution: `\u001B[31mverifier\u001B[0m`,
                expiresAtMs: 1_700_604_800_000,
              },
            ],
            untrustedTitle: `\u001B[31m\u202E${cleanTitle}\u001B[0m`,
            untrustedSummary: `Summary for \u202E${cleanTitle}`,
            budgetSpentMicroCents: 150,
            activeExecutionMs: 45_000,
            projectedAtMs: 1_700_000_000_000,
          }
          const first = yield* projectPatchReportPure({
            ...baseInput,
            reportId: PatchReportId.make('prp_det_1'),
          })
          const second = yield* projectPatchReportPure({
            ...baseInput,
            reportId: PatchReportId.make('prp_det_2'),
            projectedAtMs: 1_700_000_009_999,
          })
          // Fact contentDigest is invariant across ephemeral reportId / projectedAtMs
          expect(first.contentDigest).toBe(second.contentDigest)

          const trimmedTitle = Str.trim(cleanTitle)
          const expectedTitle = Match.value(trimmedTitle.length > 0).pipe(
            Match.when(true, () => trimmedTitle),
            Match.when(false, () => 'Untitled Change Request'),
            Match.exhaustive,
          )
          expect(first.sanitizedTitle).toBe(expectedTitle)
          expect(first.artifacts[0]?.label).not.toContain('\u202E')
          expect(first.artifacts[0]?.label).not.toContain('\r')
          expect(first.artifacts[0]?.producerAttribution).toBe('verifier')
          expect(first.challengeLineage[0]?.reason).not.toContain('\u202E')
          expect(first.challengeLineage[0]?.reason).not.toContain('\u009B')

          if (waivedCount > 0) {
            expect(first.outcome).toBe('incomplete')
            expect(first.regressionClassification).toBe('infeasible')
            expect(first.infeasibleReason).toBeDefined()
          } else {
            expect(first.outcome).toBe('passed')
            expect(first.regressionClassification).toBe('demonstrated')
          }

          const mismatchedExit = yield* Effect.exit(
            projectPatchReportPure({
              ...baseInput,
              reportId: PatchReportId.make('prp_bad_flow'),
              informationFlow: {
                ...sampleInfoFlow,
                candidateSha: BASE_SHA,
              },
            }),
          )
          expect(extractFailure(mismatchedExit)?.reason).toBe(
            'report_information_flow_mismatch',
          )
        }),
    )

    it.effect(
      'Given a persisted Patch Report with an available artifact, When the artifact expires and forge writes attempt bogus future, equal, or stale versions, Then expiry re-projects reportVersion 2, bogus future v99 is rejected, and stale/equal versions fail with ReportPublicationFenceError',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'a projected Patch Report v1 with one available evidence artifact',
              Effect.gen(function* () {
                const handle = yield* makeInMemoryVerifierLedgerStore
                const artifact: ReportArtifactRef = {
                  artifactId: ArtifactId.make('art_log_1'),
                  label: 'supervisor-log',
                  sha256: sha256Hex('log-bytes'),
                  byteSize: 4096,
                  availability: 'available',
                  assuranceClass: 'executed_in_candidate_controlled_runtime',
                  producerAttribution: 'patchplane-verifier',
                  expiresAtMs: 1_700_604_800_000,
                }
                yield* handle.store.upsertReportArtifact({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  artifact,
                  nowMs: 1_700_000_000_000,
                })
                const reportV1 = yield* projectAndPersistPatchReport({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: AttemptId.make('att_rep_1'),
                  attemptGeneration: 1,
                  headSha: HEAD_SHA,
                  tarballSha256: TARBALL_SHA,
                  judged: sampleJudged,
                  waivedRequirementsCount: 0,
                  derivedCheckSetDigest: DERIVED_DIGEST,
                  informationFlow: sampleInfoFlow,
                  untrustedTitle: 'Fix timezone import',
                  untrustedSummary: 'Verified +05:00 offset',
                }).pipe(
                  Effect.provideService(VerifierLedgerStore, handle.store),
                )
                return { handle, artifact, reportV1 }
              }),
            )

            const outcomes = yield* when(
              'a missing artifact expiry returns None, the real artifact expires to v2, bogus v99 is attempted, v2 publishes, and equal v2 + stale v1 publications are attempted',
              Effect.gen(function* () {
                const missingExpiry = yield* reprojectReportOnArtifactExpiry({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  artifactId: ArtifactId.make('art_does_not_exist'),
                })
                const maybeV2 = yield* reprojectReportOnArtifactExpiry({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  artifactId: setup.artifact.artifactId,
                })
                const bogusFutureExit = yield* Effect.exit(
                  publishPatchReportFenced({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    targetKind: 'check_run',
                    externalId: 'gh_check_99',
                    reportVersion: 99,
                  }),
                )
                const pubV2 = yield* publishPatchReportFenced({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  targetKind: 'check_run',
                  externalId: 'gh_check_99',
                  reportVersion: 2,
                })
                const equalPubV2 = yield* Effect.exit(
                  publishPatchReportFenced({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    targetKind: 'check_run',
                    externalId: 'gh_check_99',
                    reportVersion: 2,
                  }),
                )
                const stalePubV1 = yield* Effect.exit(
                  publishPatchReportFenced({
                    organizationId: ORG_ID,
                    changeRequestKey: CR_KEY,
                    targetKind: 'check_run',
                    externalId: 'gh_check_99',
                    reportVersion: 1,
                  }),
                )
                return {
                  missingExpiry,
                  maybeV2,
                  bogusFutureExit,
                  pubV2,
                  equalPubV2,
                  stalePubV1,
                }
              }).pipe(
                Effect.provideService(VerifierLedgerStore, setup.handle.store),
              ),
            )

            yield* then(
              'missing artifact produces None, v2 marks the artifact expired, bogus v99 fails with StoragePersistenceError, and equal/stale writes fail with exact ReportPublicationFenceError',
              Effect.sync(() => {
                expect(Option.isNone(outcomes.missingExpiry)).toBe(true)
                expect(setup.reportV1.reportVersion).toBe(1)
                expect(Option.isSome(outcomes.maybeV2)).toBe(true)
                if (Option.isSome(outcomes.maybeV2)) {
                  expect(outcomes.maybeV2.value.reportVersion).toBe(2)
                  expect(outcomes.maybeV2.value.contentDigest).not.toBe(
                    setup.reportV1.contentDigest,
                  )
                  expect(
                    outcomes.maybeV2.value.artifacts[0]?.availability,
                  ).toBe('expired')
                }
                expect(extractFailure(outcomes.bogusFutureExit)?._tag).toBe(
                  'StoragePersistenceError',
                )
                expect(outcomes.pubV2.publishedReportVersion).toBe(2)
                expect(extractFailure(outcomes.equalPubV2)?._tag).toBe(
                  'ReportPublicationFenceError',
                )
                const staleErr = extractFailure(outcomes.stalePubV1)
                expect(staleErr?._tag).toBe('ReportPublicationFenceError')
                if (staleErr?._tag === 'ReportPublicationFenceError') {
                  expect(staleErr.attemptedVersion).toBe(1)
                  expect(staleErr.publishedVersion).toBe(2)
                }
              }),
            )
          }),
        ),
    )
  })
})
