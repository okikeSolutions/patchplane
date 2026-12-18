import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import type * as Option from 'effect/Option'
import * as Str from 'effect/String'
import {
  DomainValidationError,
  type ReportPublicationFenceError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  type ArtifactId,
  type AttemptId,
  type AttemptOutcome,
  type ChangeRequestKey,
  type CommitSha,
  type OrganizationId,
  PatchReportId,
  type Sha256Hex,
} from '@patchplane/domain/ids'
import {
  computePatchReportContentDigest,
  type ForgePublicationRecord,
  type ForgePublicationTargetKind,
  type PatchReportSnapshot,
  type ReportArtifactRef,
} from '@patchplane/domain/report'
import {
  type ChallengeLineageEntry,
  type InformationFlowManifest,
  type JudgedVerificationResult,
  neutralizeHostileText,
  type RegressionClassification,
} from '@patchplane/domain/verifier'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'

export interface ProjectPatchReportPureInput {
  readonly reportId: PatchReportId
  readonly reportVersion: number
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly attemptGeneration: number
  readonly headSha: CommitSha
  readonly tarballSha256: Sha256Hex
  readonly judged: JudgedVerificationResult
  readonly waivedRequirementsCount: number
  readonly derivedCheckSetDigest: Sha256Hex
  readonly informationFlow: InformationFlowManifest
  readonly challengeLineage: ReadonlyArray<ChallengeLineageEntry>
  readonly artifacts: ReadonlyArray<ReportArtifactRef>
  readonly untrustedTitle: string
  readonly untrustedSummary: string
  readonly budgetSpentMicroCents: number
  readonly activeExecutionMs: number
  readonly projectedAtMs: number
}

const sanitizeNonEmptyLabel = (raw: string, fallback: string): string => {
  const cleaned = Str.trim(Str.replace(/\n+/g, ' ')(neutralizeHostileText(raw)))
  return Match.value(cleaned.length > 0).pipe(
    Match.when(true, () => cleaned),
    Match.when(false, () => fallback),
    Match.exhaustive,
  )
}

/**
 * Pure deterministic Patch Report projection (ADR 0012 §4.1, §1.5, §1.7):
 * - Verifies `informationFlow` provenance matches top-level candidate/check-set digests.
 * - Neutralizes hostile Unicode bidi (Trojan Source), 7-bit/8-bit ANSI escapes,
 *   and bare CR across titles, summaries, artifact labels, producer attributions,
 *   and challenge reasons.
 * - Waiver honesty: when `waivedRequirementsCount > 0`, never emits `outcome: 'passed'`
 *   (downgrades to `'incomplete'`) and never labels regression `'demonstrated'`
 *   (downgrades to `'infeasible'` with an explicit `infeasibleReason`).
 * - Computes a canonical SHA-256 `contentDigest` strictly from authoritative facts.
 */
export const projectPatchReportPure = (
  input: ProjectPatchReportPureInput,
): Effect.Effect<PatchReportSnapshot, DomainValidationError> =>
  Effect.gen(function* () {
    if (
      input.informationFlow.candidateSha !== input.headSha ||
      input.informationFlow.candidateTarballSha256 !== input.tarballSha256 ||
      input.informationFlow.derivedCheckSetDigest !==
        input.derivedCheckSetDigest
    ) {
      return yield* DomainValidationError.make({
        field: 'informationFlow',
        reason: 'report_information_flow_mismatch',
      })
    }

    const sanitizedTitle = sanitizeNonEmptyLabel(
      input.untrustedTitle,
      'Untitled Change Request',
    )
    const sanitizedSummary = sanitizeNonEmptyLabel(
      input.untrustedSummary,
      'Verification summary unavailable',
    )

    const sanitizedArtifacts: ReadonlyArray<ReportArtifactRef> = Arr.map(
      input.artifacts,
      (artifact) => ({
        ...artifact,
        label: sanitizeNonEmptyLabel(artifact.label, 'artifact'),
        producerAttribution: sanitizeNonEmptyLabel(
          artifact.producerAttribution,
          'unknown-producer',
        ),
      }),
    )

    const sanitizedLineage: ReadonlyArray<ChallengeLineageEntry> = Arr.map(
      input.challengeLineage,
      (entry) => ({
        ...entry,
        reason: sanitizeNonEmptyLabel(entry.reason, 'Challenge recorded'),
      }),
    )

    // Waivers never turn missing evidence into a passing result or a demonstrated
    // regression (V2 Spec §25 & ADR 0012 §1.7).
    const hasWaivers = input.waivedRequirementsCount > 0
    const outcome: AttemptOutcome = Match.value(input.judged.outcome).pipe(
      Match.when('passed', () =>
        Match.value(hasWaivers).pipe(
          Match.when(true, () => 'incomplete' as const),
          Match.when(false, () => 'passed' as const),
          Match.exhaustive,
        ),
      ),
      Match.orElse((other) => other),
    )

    const regressionClassification: RegressionClassification | undefined =
      Match.value(input.judged.regressionClassification).pipe(
        Match.when('demonstrated', () =>
          Match.value(hasWaivers).pipe(
            Match.when(true, () => 'infeasible' as const),
            Match.when(false, () => 'demonstrated' as const),
            Match.exhaustive,
          ),
        ),
        Match.orElse((other) => other),
      )

    const baseInfeasibleReason = Match.value(
      input.judged.infeasibleReason,
    ).pipe(
      Match.when(undefined, () => undefined),
      Match.orElse((raw) =>
        sanitizeNonEmptyLabel(raw, 'Infeasible comparison'),
      ),
    )

    const sanitizedInfeasibleReason = Match.value(
      regressionClassification === 'infeasible',
    ).pipe(
      Match.when(
        true,
        () =>
          baseInfeasibleReason ??
          'Requirement waived; regression demonstration incomplete',
      ),
      Match.when(false, () => baseInfeasibleReason),
      Match.exhaustive,
    )

    const optionalRegression = Match.value(regressionClassification).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((value) => ({ regressionClassification: value })),
    )
    const optionalInfeasible = Match.value(sanitizedInfeasibleReason).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((value) => ({ infeasibleReason: value })),
    )
    const reportWithoutDigest: Omit<PatchReportSnapshot, 'contentDigest'> = {
      reportId: input.reportId,
      reportVersion: input.reportVersion,
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      attemptId: input.attemptId,
      attemptGeneration: input.attemptGeneration,
      headSha: input.headSha,
      tarballSha256: input.tarballSha256,
      outcome,
      assuranceClass: input.judged.assuranceClass,
      ...optionalRegression,
      ...optionalInfeasible,
      waivedRequirementsCount: input.waivedRequirementsCount,
      derivedCheckSetDigest: input.derivedCheckSetDigest,
      informationFlow: input.informationFlow,
      challengeLineage: sanitizedLineage,
      artifacts: sanitizedArtifacts,
      sanitizedTitle,
      sanitizedSummary,
      budgetSpentMicroCents: input.budgetSpentMicroCents,
      activeExecutionMs: input.activeExecutionMs,
      projectedAtMs: input.projectedAtMs,
    }

    return {
      ...reportWithoutDigest,
      contentDigest: computePatchReportContentDigest(reportWithoutDigest),
    }
  })

export interface PersistProjectedReportInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly attemptGeneration: number
  readonly headSha: CommitSha
  readonly tarballSha256: Sha256Hex
  readonly judged: JudgedVerificationResult
  readonly waivedRequirementsCount: number
  readonly derivedCheckSetDigest: Sha256Hex
  readonly informationFlow: InformationFlowManifest
  readonly untrustedTitle: string
  readonly untrustedSummary: string
}

/**
 * Atomically reads authoritative Postgres facts, allocates the next monotonic
 * `reportVersion` under a `change_requests` row lock, projects, and persists
 * the new Patch Report inside a single transaction (ADR 0012 §4.1).
 *
 * @stability unstable
 */
export const projectAndPersistPatchReport = (
  input: PersistProjectedReportInput,
): Effect.Effect<
  PatchReportSnapshot,
  DomainValidationError | StoragePersistenceError,
  VerifierLedgerStore | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    const store = yield* VerifierLedgerStore
    const random = yield* SecureRandom.SecureRandom
    const nowMs = yield* Clock.currentTimeMillis
    const rawId = yield* random.uuidV7()

    return yield* store.projectPatchReportAtomic({
      reportId: PatchReportId.make(`prp_${rawId}`),
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      attemptId: input.attemptId,
      attemptGeneration: input.attemptGeneration,
      headSha: input.headSha,
      tarballSha256: input.tarballSha256,
      judged: input.judged,
      waivedRequirementsCount: input.waivedRequirementsCount,
      derivedCheckSetDigest: input.derivedCheckSetDigest,
      informationFlow: input.informationFlow,
      untrustedTitle: input.untrustedTitle,
      untrustedSummary: input.untrustedSummary,
      projectedAtMs: nowMs,
    })
  }).pipe(
    withObservedSpan('PatchReportProjector.projectAndPersistPatchReport', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
    }),
  )

/**
 * Atomically marks a CR-scoped artifact `'expired'` and re-projects the latest
 * Patch Report inside one transaction (returning `Option.none()` if the artifact
 * does not belong to the target Change Request or no prior report exists)
 * (ADR 0012 §4.2).
 *
 * @stability unstable
 */
export const reprojectReportOnArtifactExpiry = (input: {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly artifactId: ArtifactId
}): Effect.Effect<
  Option.Option<PatchReportSnapshot>,
  StoragePersistenceError,
  VerifierLedgerStore | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    const store = yield* VerifierLedgerStore
    const random = yield* SecureRandom.SecureRandom
    const nowMs = yield* Clock.currentTimeMillis
    const rawId = yield* random.uuidV7()

    return yield* store.expireArtifactAndReprojectAtomic({
      nextReportId: PatchReportId.make(`prp_${rawId}`),
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      artifactId: input.artifactId,
      availability: 'expired',
      nowMs,
    })
  }).pipe(
    withObservedSpan('PatchReportProjector.reprojectReportOnArtifactExpiry', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      artifactId: input.artifactId,
    }),
  )

/**
 * Records a fenced forge publication (`check_run` or `pr_comment`), verifying
 * the target `reportVersion` exists and refusing out-of-order writes whose
 * `reportVersion` is older than or equal to the already-published monotonic
 * version (ADR 0012 §4.3).
 */
export const publishPatchReportFenced = (input: {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly targetKind: ForgePublicationTargetKind
  readonly externalId: string
  readonly reportVersion: number
}): Effect.Effect<
  ForgePublicationRecord,
  ReportPublicationFenceError | StoragePersistenceError,
  VerifierLedgerStore
> =>
  Effect.gen(function* () {
    const store = yield* VerifierLedgerStore
    const nowMs = yield* Clock.currentTimeMillis
    return yield* store.recordForgePublicationFenced({
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      targetKind: input.targetKind,
      externalId: input.externalId,
      reportVersion: input.reportVersion,
      publishedAtMs: nowMs,
    })
  }).pipe(
    withObservedSpan('PatchReportProjector.publishPatchReportFenced', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      targetKind: input.targetKind,
    }),
  )
