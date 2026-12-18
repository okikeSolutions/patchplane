import * as Arr from 'effect/Array'
import * as Match from 'effect/Match'
import * as Order from 'effect/Order'
import * as Schema from 'effect/Schema'
import { sha256Hex } from './authority.ts'
import {
  ArtifactId,
  AttemptId,
  AttemptOutcome,
  ChangeRequestKey,
  CommitSha,
  OrganizationId,
  PatchReportId,
  Sha256Hex,
} from './ids.ts'
import {
  AssuranceClass,
  ChallengeLineageEntry,
  InformationFlowManifest,
  RegressionClassification,
} from './verifier.ts'

export const ArtifactAvailability = Schema.Literals([
  'available',
  'expired',
  'missing',
  'digest_mismatch',
])
export type ArtifactAvailability = typeof ArtifactAvailability.Type

export const ReportArtifactRef = Schema.Struct({
  artifactId: ArtifactId,
  label: Schema.NonEmptyString,
  sha256: Sha256Hex,
  byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  availability: ArtifactAvailability,
  assuranceClass: AssuranceClass,
  producerAttribution: Schema.NonEmptyString,
  expiresAtMs: Schema.Finite,
})
export type ReportArtifactRef = typeof ReportArtifactRef.Type

export const PatchReportSnapshot = Schema.Struct({
  reportId: PatchReportId,
  reportVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  attemptGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
  headSha: CommitSha,
  tarballSha256: Sha256Hex,
  outcome: AttemptOutcome,
  assuranceClass: AssuranceClass,
  regressionClassification: Schema.optional(RegressionClassification),
  infeasibleReason: Schema.optional(Schema.NonEmptyString),
  waivedRequirementsCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  derivedCheckSetDigest: Sha256Hex,
  informationFlow: InformationFlowManifest,
  challengeLineage: Schema.Array(ChallengeLineageEntry),
  artifacts: Schema.Array(ReportArtifactRef),
  sanitizedTitle: Schema.NonEmptyString,
  sanitizedSummary: Schema.NonEmptyString,
  budgetSpentMicroCents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  activeExecutionMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  projectedAtMs: Schema.Finite,
  contentDigest: Sha256Hex,
})
export type PatchReportSnapshot = typeof PatchReportSnapshot.Type

export const ForgePublicationTargetKind = Schema.Literals([
  'check_run',
  'pr_comment',
])
export type ForgePublicationTargetKind = typeof ForgePublicationTargetKind.Type

export const ForgePublicationRecord = Schema.Struct({
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  targetKind: ForgePublicationTargetKind,
  externalId: Schema.NonEmptyString,
  publishedReportVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  publishedAtMs: Schema.Finite,
})
export type ForgePublicationRecord = typeof ForgePublicationRecord.Type

const frame = (value: string): string => `${value.length}:${value}`

const byArtifactId: Order.Order<ReportArtifactRef> = Order.mapInput(
  Order.String,
  (artifact) => artifact.artifactId,
)

const byChallengeId: Order.Order<ChallengeLineageEntry> = Order.mapInput(
  Order.String,
  (entry) => entry.challengeId,
)

/**
 * Deterministic canonical SHA-256 digest of a projected Patch Report's
 * authoritative facts (excluding ephemeral `reportId` and `projectedAtMs`) so
 * re-projecting identical Postgres facts always produces the exact same digest
 * (ADR 0012 §4.1).
 */
export const computePatchReportContentDigest = (
  report: Omit<PatchReportSnapshot, 'contentDigest'>,
): Sha256Hex => {
  const artifactsPayload = Arr.join(
    Arr.map(Arr.sort(report.artifacts, byArtifactId), (item) =>
      Arr.join(
        Arr.map(
          [
            item.artifactId,
            item.label,
            item.sha256,
            String(item.byteSize),
            item.availability,
            item.assuranceClass,
            item.producerAttribution,
            String(item.expiresAtMs),
          ],
          frame,
        ),
        ',',
      ),
    ),
    ';',
  )
  const lineagePayload = Arr.join(
    Arr.map(Arr.sort(report.challengeLineage, byChallengeId), (entry) =>
      Arr.join(
        Arr.map(
          [
            entry.challengeId,
            entry.priorCheckSetDigest,
            entry.priorOutcome,
            entry.reason,
            entry.regeneratedCheckSetDigest,
            entry.challengedByUserId,
            String(entry.challengedAtMs),
          ],
          frame,
        ),
        ',',
      ),
    ),
    ';',
  )
  const regressionText = Match.value(report.regressionClassification).pipe(
    Match.when(undefined, () => ''),
    Match.orElse((value) => value),
  )
  const infeasibleText = Match.value(report.infeasibleReason).pipe(
    Match.when(undefined, () => ''),
    Match.orElse((value) => value),
  )
  const flow = report.informationFlow
  const flowPayload = Arr.join(
    Arr.map(
      [
        String(flow.approvedRequirementVersion),
        flow.baseSha,
        flow.candidateSha,
        flow.candidateTarballSha256,
        flow.frozenIntentDigest,
        flow.derivedCheckSetDigest,
        String(flow.phase1SawCandidateDiff),
        String(flow.phase1SawGitHistory),
        String(flow.phase1SawAgentTranscript),
        String(flow.phase1SawPrNarrative),
        String(flow.phase2SawGitHistory),
        String(flow.phase2SawPrNarrative),
        String(flow.executionSupervisorChannel),
      ],
      frame,
    ),
    ',',
  )
  return sha256Hex(
    Arr.join(
      Arr.map(
        [
          'patchplane-patch-report-v2',
          String(report.reportVersion),
          report.organizationId,
          report.changeRequestKey,
          report.attemptId,
          String(report.attemptGeneration),
          report.headSha,
          report.tarballSha256,
          report.outcome,
          report.assuranceClass,
          regressionText,
          infeasibleText,
          String(report.waivedRequirementsCount),
          report.derivedCheckSetDigest,
          flowPayload,
          report.sanitizedTitle,
          report.sanitizedSummary,
          String(report.budgetSpentMicroCents),
          String(report.activeExecutionMs),
          artifactsPayload,
          lineagePayload,
        ],
        frame,
      ),
      '|',
    ),
  )
}
