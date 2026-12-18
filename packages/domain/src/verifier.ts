import * as Arr from 'effect/Array'
import { pipe } from 'effect/Function'
import * as Match from 'effect/Match'
import * as Order from 'effect/Order'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { sha256Hex } from './authority.ts'
import {
  AttemptOutcome,
  ChallengeId,
  CheckIntentId,
  CommitSha,
  DerivedCheckSetId,
  Sha256Hex,
  UserId,
} from './ids.ts'

/**
 * Strips Unicode bidirectional (Trojan Source) control characters, 7-bit & 8-bit
 * C1 ANSI terminal escape sequences, bare carriage returns (`\r`), and C0/C1
 * control characters from untrusted text (ADR 0012 §1.5).
 */
const UNICODE_BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g
const ANSI_ESCAPE_SEQUENCES =
  // eslint-disable-next-line no-control-regex
  /(?:\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|\u009B[0-?]*[ -/]*[@-~]|\u009D[^\u009C\u0007]*(?:\u009C|\u0007))/g
const CONTROL_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000D\u000E-\u001F\u007F-\u009F]/g
const UNTRUSTED_DELIMITER_TOKEN = /\[\/?UNTRUSTED\b/gi

export const neutralizeHostileText = (raw: string): string =>
  pipe(
    raw,
    Str.replace(ANSI_ESCAPE_SEQUENCES, ''),
    Str.replace(UNICODE_BIDI_CONTROLS, ''),
    Str.replace(CONTROL_CHARS, ''),
  )

export const delimitUntrustedText = (input: {
  readonly label: string
  readonly raw: string
}): string => {
  const safeLabel = Str.trim(
    Str.replace(/[\r\n[\]]/g, '')(neutralizeHostileText(input.label)),
  )
  const safeValue = Str.replace(
    UNTRUSTED_DELIMITER_TOKEN,
    '[ESCAPED_UNTRUSTED',
  )(neutralizeHostileText(input.raw))
  return `[UNTRUSTED ${safeLabel}] ${safeValue} [/UNTRUSTED ${safeLabel}]`
}

export const ArchiveEntryKind = Schema.Literals([
  'file',
  'directory',
  'symlink',
  'hardlink',
  'fifo',
  'character_device',
  'block_device',
])
export type ArchiveEntryKind = typeof ArchiveEntryKind.Type

export const ArchiveEntryMetadata = Schema.Struct({
  path: Schema.NonEmptyString,
  kind: ArchiveEntryKind,
  byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type ArchiveEntryMetadata = typeof ArchiveEntryMetadata.Type

export const ArchivePolicyLimits = Schema.Struct({
  maxFiles: Schema.Int.check(Schema.isGreaterThan(0)),
  maxTotalBytes: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type ArchivePolicyLimits = typeof ArchivePolicyLimits.Type

export const DEFAULT_ARCHIVE_POLICY_LIMITS: ArchivePolicyLimits = {
  maxFiles: 25_000,
  maxTotalBytes: 256 * 1024 * 1024,
}

export const TrustedSourceTree = Schema.Struct({
  commitSha: CommitSha,
  tarballSha256: Sha256Hex,
  fileCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  totalBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hasGitDirectory: Schema.Literal(false),
  prNarrativeExcluded: Schema.Literal(true),
})
export type TrustedSourceTree = typeof TrustedSourceTree.Type

export const ExtensionSourceOrigin = Schema.Literals([
  'default_branch',
  'merge_base',
  'approved_version',
])
export type ExtensionSourceOrigin = typeof ExtensionSourceOrigin.Type

export const ExtensionManifestRef = Schema.Struct({
  extensionPath: Schema.NonEmptyString,
  sourceOrigin: ExtensionSourceOrigin,
  sourceCommitSha: CommitSha,
  contentSha256: Sha256Hex,
})
export type ExtensionManifestRef = typeof ExtensionManifestRef.Type

export const CheckAssertionKind = Schema.Literals([
  'equals',
  'matches_pattern',
  'exit_code',
  'contains',
  'not_contains',
  'invariant',
])
export type CheckAssertionKind = typeof CheckAssertionKind.Type

export const FrozenOracleSpec = Schema.Struct({
  oracleId: Schema.NonEmptyString,
  kind: CheckAssertionKind,
  expectedValueDigest: Sha256Hex,
  isNegativeControl: Schema.Boolean,
})
export type FrozenOracleSpec = typeof FrozenOracleSpec.Type

export const Phase1CheckIntent = Schema.Struct({
  intentId: CheckIntentId,
  requirementVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.NonEmptyString,
  oracles: Schema.NonEmptyArray(FrozenOracleSpec),
  isRegressionCheck: Schema.Boolean,
})
export type Phase1CheckIntent = typeof Phase1CheckIntent.Type

export const FrozenCheckIntentSet = Schema.Struct({
  requirementVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  baseSha: CommitSha,
  intents: Schema.NonEmptyArray(Phase1CheckIntent),
  frozenIntentDigest: Sha256Hex,
})
export type FrozenCheckIntentSet = typeof FrozenCheckIntentSet.Type

export const AdaptedCheckBinding = Schema.Struct({
  intentId: CheckIntentId,
  targetPath: Schema.NonEmptyString,
  entrypoint: Schema.NonEmptyString,
  preservedOracles: Schema.NonEmptyArray(FrozenOracleSpec),
  sourceCodeDigest: Sha256Hex,
})
export type AdaptedCheckBinding = typeof AdaptedCheckBinding.Type

export const DerivedCheckSet = Schema.Struct({
  checkSetId: DerivedCheckSetId,
  digest: Sha256Hex,
  requirementVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  baseSha: CommitSha,
  frozenIntentDigest: Sha256Hex,
  bindings: Schema.NonEmptyArray(AdaptedCheckBinding),
  challengeParentDigest: Schema.optional(Sha256Hex),
  challengeReason: Schema.optional(Schema.NonEmptyString),
})
export type DerivedCheckSet = typeof DerivedCheckSet.Type

export const CheckObservedOutcome = Schema.Literals([
  'pass',
  'fail',
  'error',
  'skipped',
])
export type CheckObservedOutcome = typeof CheckObservedOutcome.Type

export const CanaryCheckResult = Schema.Struct({
  canaryId: Schema.NonEmptyString,
  expectedOutcome: Schema.Literal('fail'),
  observedOutcome: Schema.Literals(['pass', 'fail', 'error']),
})
export type CanaryCheckResult = typeof CanaryCheckResult.Type

export const SupervisorCheckResult = Schema.Struct({
  intentId: CheckIntentId,
  observedOutcome: CheckObservedOutcome,
  baseOutcome: Schema.optional(CheckObservedOutcome),
  isRegressionCheck: Schema.Boolean,
  flakyFailures: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  artifactDigests: Schema.Array(Sha256Hex),
})
export type SupervisorCheckResult = typeof SupervisorCheckResult.Type

export const AssuranceClass = Schema.Literals([
  'executed_in_candidate_controlled_runtime',
  'external_black_box',
  'imported_observation',
])
export type AssuranceClass = typeof AssuranceClass.Type

export const RegressionClassification = Schema.Literals([
  'demonstrated',
  'not_reproducible_on_base',
  'infeasible',
  'tampered',
])
export type RegressionClassification = typeof RegressionClassification.Type

/**
 * Records exact information-flow isolation for Phase-1 derivation, Phase-2
 * adaptation, and isolated supervisor execution (ADR 0012 §1.3–1.4).
 */
export const InformationFlowManifest = Schema.Struct({
  phase1SawCandidateDiff: Schema.Literal(false),
  phase1SawGitHistory: Schema.Literal(false),
  phase1SawAgentTranscript: Schema.Literal(false),
  phase1SawPrNarrative: Schema.Literal(false),
  phase2SawGitHistory: Schema.Literal(false),
  phase2SawPrNarrative: Schema.Literal(false),
  approvedRequirementVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  baseSha: CommitSha,
  candidateSha: CommitSha,
  candidateTarballSha256: Sha256Hex,
  frozenIntentDigest: Sha256Hex,
  derivedCheckSetDigest: Sha256Hex,
  executionSupervisorChannel: Schema.Literal(true),
})
export type InformationFlowManifest = typeof InformationFlowManifest.Type

export const ChallengeLineageEntry = Schema.Struct({
  challengeId: ChallengeId,
  priorCheckSetDigest: Sha256Hex,
  priorOutcome: AttemptOutcome,
  reason: Schema.NonEmptyString,
  regeneratedCheckSetDigest: Sha256Hex,
  challengedByUserId: UserId,
  challengedAtMs: Schema.Finite,
})
export type ChallengeLineageEntry = typeof ChallengeLineageEntry.Type

export const JudgedVerificationResult = Schema.Struct({
  outcome: AttemptOutcome,
  assuranceClass: AssuranceClass,
  tamperDetected: Schema.Boolean,
  flakyCheckCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  regressionClassification: Schema.optional(RegressionClassification),
  infeasibleReason: Schema.optional(Schema.NonEmptyString),
  checkResults: Schema.Array(SupervisorCheckResult),
  canaryResults: Schema.Array(CanaryCheckResult),
})
export type JudgedVerificationResult = typeof JudgedVerificationResult.Type

const frame = (value: string): string => `${value.length}:${value}`

const byOracleId: Order.Order<FrozenOracleSpec> = Order.mapInput(
  Order.String,
  (spec) => spec.oracleId,
)

const byIntentId: Order.Order<Phase1CheckIntent> = Order.mapInput(
  Order.String,
  (intent) => intent.intentId,
)

const serializeOracle = (oracle: FrozenOracleSpec): string =>
  Arr.join(
    Arr.map(
      [
        oracle.oracleId,
        oracle.kind,
        oracle.expectedValueDigest,
        Match.value(oracle.isNegativeControl).pipe(
          Match.when(true, () => '1'),
          Match.when(false, () => '0'),
          Match.exhaustive,
        ),
      ],
      frame,
    ),
    ',',
  )

/**
 * Deterministic canonical SHA-256 digest of Phase-1 frozen check intents,
 * order-independent across intents and oracles (ADR 0012 §1.3).
 */
export const computeFrozenIntentDigest = (input: {
  readonly requirementVersion: number
  readonly baseSha: CommitSha
  readonly intents: ReadonlyArray<Phase1CheckIntent>
}): Sha256Hex => {
  const sortedIntents = Arr.sort(input.intents, byIntentId)
  const serializedIntents = Arr.map(sortedIntents, (intent) => {
    const sortedOracles = Arr.sort(intent.oracles, byOracleId)
    const oraclePayload = Arr.join(Arr.map(sortedOracles, serializeOracle), ';')
    return Arr.join(
      Arr.map(
        [
          intent.intentId,
          String(intent.requirementVersion),
          intent.title,
          Match.value(intent.isRegressionCheck).pipe(
            Match.when(true, () => '1'),
            Match.when(false, () => '0'),
            Match.exhaustive,
          ),
          oraclePayload,
        ],
        frame,
      ),
      ':',
    )
  })
  return sha256Hex(
    Arr.join(
      Arr.map(
        [
          'patchplane-frozen-intent-v2',
          String(input.requirementVersion),
          input.baseSha,
          Arr.join(serializedIntents, '|'),
        ],
        frame,
      ),
      '|',
    ),
  )
}

const byAdaptedIntentId: Order.Order<AdaptedCheckBinding> = Order.mapInput(
  Order.String,
  (binding) => binding.intentId,
)

export const computeAdaptedBindingsDigest = (
  bindings: ReadonlyArray<AdaptedCheckBinding>,
): Sha256Hex => {
  const serialized = Arr.map(Arr.sort(bindings, byAdaptedIntentId), (binding) =>
    Arr.join(
      Arr.map(
        [
          binding.intentId,
          binding.targetPath,
          binding.entrypoint,
          binding.sourceCodeDigest,
          Arr.join(
            Arr.map(
              Arr.sort(binding.preservedOracles, byOracleId),
              serializeOracle,
            ),
            ';',
          ),
        ],
        frame,
      ),
      ':',
    ),
  )
  return sha256Hex(
    Arr.join(
      Arr.map(
        ['patchplane-adapted-bindings-v2', Arr.join(serialized, '|')],
        frame,
      ),
      '|',
    ),
  )
}

/**
 * Canonical derived check set digest bound to
 * `(approvedRequirementVersion, baseSha, frozenIntentDigest)` for baseline runs
 * so implementation-only pushes reuse the exact check set without re-deriving
 * (ADR 0012 §1.6), and additionally bound to `(challengeParentDigest, adaptedBindingsDigest)`
 * when regenerated via a Derived Check Challenge so challenged check sets never
 * collide with the defective parent check set.
 */
export const computeDerivedCheckSetDigest = (input: {
  readonly requirementVersion: number
  readonly baseSha: CommitSha
  readonly frozenIntentDigest: Sha256Hex
  readonly challengeParentDigest?: Sha256Hex
  readonly adaptedBindingsDigest?: Sha256Hex
}): Sha256Hex => {
  const baseSegments = [
    'patchplane-derived-check-set-v2',
    String(input.requirementVersion),
    input.baseSha,
    input.frozenIntentDigest,
  ]
  const segments = Match.value(input.challengeParentDigest).pipe(
    Match.when(undefined, () => baseSegments),
    Match.orElse((parentDigest) => [
      ...baseSegments,
      'challenge',
      parentDigest,
      input.adaptedBindingsDigest ?? '',
    ]),
  )
  return sha256Hex(Arr.join(Arr.map(segments, frame), '|'))
}
