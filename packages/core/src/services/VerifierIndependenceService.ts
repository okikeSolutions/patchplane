import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Str from 'effect/String'
import {
  type BudgetDeniedError,
  ChallengeValidationError,
  OracleIntegrityViolationError,
  type StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  type AttemptOutcome,
  ChallengeId,
  type ChangeRequestKey,
  type CommitSha,
  DerivedCheckSetId,
  type OrganizationId,
  type Sha256Hex,
  type UserId,
} from '@patchplane/domain/ids'
import {
  type AdaptedCheckBinding,
  type AssuranceClass,
  type CanaryCheckResult,
  type ChallengeLineageEntry,
  type CheckObservedOutcome,
  computeAdaptedBindingsDigest,
  computeDerivedCheckSetDigest,
  computeFrozenIntentDigest,
  type DerivedCheckSet,
  type FrozenCheckIntentSet,
  type FrozenOracleSpec,
  type InformationFlowManifest,
  type JudgedVerificationResult,
  type Phase1CheckIntent,
  type RegressionClassification,
  type SupervisorCheckResult,
} from '@patchplane/domain/verifier'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import { validateSafeRelativePath } from './ArchiveAndExtensionGuard.ts'

export interface FreezePhase1Input {
  readonly requirementVersion: number
  readonly baseSha: CommitSha
  readonly intents: ReadonlyArray<Phase1CheckIntent>
  readonly sawCandidateDiff: boolean
  readonly sawGitHistory: boolean
  readonly sawAgentTranscript: boolean
  readonly sawPrNarrative: boolean
}

const framePart = (value: string): string => `${value.length}:${value}`

const oracleFingerprint = (oracle: FrozenOracleSpec): string =>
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
      framePart,
    ),
    '|',
  )

/**
 * Phase-1 check derivation boundary (ADR 0012 §1.3):
 * Rejects any derivation that observed untrusted candidate diff, `.git` history,
 * implementing agent transcripts, or PR narrative; rejects duplicate intent/oracle
 * IDs or mismatched requirement versions; then freezes the canonical SHA-256
 * digest of all check intents and oracles before Phase-2 adaptation.
 */
export const freezePhase1CheckIntents = (
  input: FreezePhase1Input,
): Effect.Effect<FrozenCheckIntentSet, OracleIntegrityViolationError> =>
  Effect.gen(function* () {
    if (
      input.sawCandidateDiff ||
      input.sawGitHistory ||
      input.sawAgentTranscript ||
      input.sawPrNarrative
    ) {
      return yield* OracleIntegrityViolationError.make({
        reason: 'phase1_contaminated_with_candidate_input',
      })
    }
    if (!Arr.isReadonlyArrayNonEmpty(input.intents)) {
      return yield* OracleIntegrityViolationError.make({
        reason: 'empty_check_intents',
      })
    }

    const seenIntents = new Set<string>()
    for (const intent of input.intents) {
      if (intent.requirementVersion !== input.requirementVersion) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'requirement_version_mismatch',
          intentId: intent.intentId,
        })
      }
      if (seenIntents.has(intent.intentId)) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'duplicate_check_intent',
          intentId: intent.intentId,
        })
      }
      seenIntents.add(intent.intentId)

      const seenOracles = new Set<string>()
      for (const oracle of intent.oracles) {
        if (seenOracles.has(oracle.oracleId)) {
          return yield* OracleIntegrityViolationError.make({
            reason: 'duplicate_oracle_spec',
            intentId: intent.intentId,
          })
        }
        seenOracles.add(oracle.oracleId)
      }
    }

    const frozenIntentDigest = computeFrozenIntentDigest({
      requirementVersion: input.requirementVersion,
      baseSha: input.baseSha,
      intents: input.intents,
    })
    return {
      requirementVersion: input.requirementVersion,
      baseSha: input.baseSha,
      intents: input.intents,
      frozenIntentDigest,
    }
  }).pipe(
    withObservedSpan('VerifierIndependence.freezePhase1CheckIntents', {
      requirementVersion: input.requirementVersion,
    }),
  )

export interface SealAdaptedCheckSetInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly candidateSha: CommitSha
  readonly candidateTarballSha256: Sha256Hex
  readonly frozenSet: FrozenCheckIntentSet
  readonly adaptedBindings: ReadonlyArray<AdaptedCheckBinding>
  readonly phase2SawGitHistory: boolean
  readonly phase2SawPrNarrative: boolean
  readonly challengeParentDigest?: Sha256Hex
  readonly challengeReason?: string
}

export interface SealedCheckSetResult {
  readonly checkSet: DerivedCheckSet
  readonly reusedExisting: boolean
  readonly informationFlow: InformationFlowManifest
}

/**
 * Phase-2 adaptation integrity gate & derived check set reuse (ADR 0012 §1.3 & §1.6):
 * - Rejects any Phase-2 run that saw `.git` history or PR narrative.
 * - Verifies `frozenSet.frozenIntentDigest` matches recomputed intent digest.
 * - Deterministically diffs every adapted binding against frozen Phase-1 intents:
 *   rejects duplicate intent/oracle IDs, oracle weakening/removal, extra unapproved
 *   oracles, unmapped/unknown intents, and unsafe `targetPath` traversals.
 * - For non-challenged implementation-only pushes, reuses an already-persisted
 *   `DerivedCheckSet` for `(approvedRequirementVersion, baseSha, frozenIntentDigest)`.
 * - For Derived Check Challenge regenerations (`challengeParentDigest` set),
 *   requires non-empty `challengeReason`, verifies the parent exists, binds the
 *   digest to `(challengeParentDigest, adaptedBindingsDigest)`, and never
 *   short-circuits to reuse the defective parent.
 *
 * @stability unstable
 */
export const validateAndSealAdaptedCheckSet = (
  input: SealAdaptedCheckSetInput,
): Effect.Effect<
  SealedCheckSetResult,
  OracleIntegrityViolationError | StoragePersistenceError,
  VerifierLedgerStore | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    const adaptedBindings = yield* Effect.succeed(input.adaptedBindings).pipe(
      Effect.filterOrFail(
        () => !input.phase2SawGitHistory && !input.phase2SawPrNarrative,
        () =>
          OracleIntegrityViolationError.make({
            reason: 'phase2_contaminated_with_metadata',
          }),
      ),
      Effect.filterOrFail(
        () =>
          computeFrozenIntentDigest({
            requirementVersion: input.frozenSet.requirementVersion,
            baseSha: input.frozenSet.baseSha,
            intents: input.frozenSet.intents,
          }) === input.frozenSet.frozenIntentDigest,
        () =>
          OracleIntegrityViolationError.make({
            reason: 'frozen_intent_digest_mismatch',
          }),
      ),
      Effect.filterOrFail(Arr.isReadonlyArrayNonEmpty, () =>
        OracleIntegrityViolationError.make({
          reason: 'unmapped_check_intent',
          intentId: input.frozenSet.intents[0].intentId,
        }),
      ),
    )

    // Validate all adapted bindings strictly (even on reuse calls) so a tampered
    // or duplicate binding can never sneak past the Phase-2 integrity gate.
    const bindingsByIntent = new Map<string, AdaptedCheckBinding>()
    for (const binding of adaptedBindings) {
      if (bindingsByIntent.has(binding.intentId)) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'duplicate_check_intent',
          intentId: binding.intentId,
        })
      }
      yield* validateSafeRelativePath(binding.targetPath).pipe(
        Effect.mapError(() =>
          OracleIntegrityViolationError.make({
            reason: 'invalid_adapted_target_path',
            intentId: binding.intentId,
          }),
        ),
      )
      bindingsByIntent.set(binding.intentId, binding)
    }

    const frozenIntentIds = new Set<string>()
    for (const intent of input.frozenSet.intents) {
      if (frozenIntentIds.has(intent.intentId)) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'duplicate_check_intent',
          intentId: intent.intentId,
        })
      }
      frozenIntentIds.add(intent.intentId)
      const binding = bindingsByIntent.get(intent.intentId)
      if (binding === undefined) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'unmapped_check_intent',
          intentId: intent.intentId,
        })
      }

      const seenPreservedIds = new Set<string>()
      const preservedSet = new Set<string>()
      for (const oracle of binding.preservedOracles) {
        if (seenPreservedIds.has(oracle.oracleId)) {
          return yield* OracleIntegrityViolationError.make({
            reason: 'duplicate_oracle_spec',
            intentId: intent.intentId,
          })
        }
        seenPreservedIds.add(oracle.oracleId)
        preservedSet.add(oracleFingerprint(oracle))
      }

      const requiredSet = new Set(Arr.map(intent.oracles, oracleFingerprint))
      if (preservedSet.size !== requiredSet.size) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'oracle_weakened_or_removed',
          intentId: intent.intentId,
        })
      }
      for (const requiredFp of requiredSet) {
        if (!preservedSet.has(requiredFp)) {
          return yield* OracleIntegrityViolationError.make({
            reason: 'oracle_weakened_or_removed',
            intentId: intent.intentId,
          })
        }
      }
    }

    for (const binding of adaptedBindings) {
      if (!frozenIntentIds.has(binding.intentId)) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'unknown_adapted_intent',
          intentId: binding.intentId,
        })
      }
    }

    const store = yield* VerifierLedgerStore
    const isChallengeRegeneration = input.challengeParentDigest !== undefined

    const trimmedChallengeReason = Match.value(input.challengeReason).pipe(
      Match.when(undefined, () => undefined),
      Match.orElse((raw) => {
        const trimmed = Str.trim(raw)
        return Match.value(trimmed.length > 0).pipe(
          Match.when(true, () => trimmed),
          Match.when(false, () => undefined),
          Match.exhaustive,
        )
      }),
    )

    if (isChallengeRegeneration) {
      if (trimmedChallengeReason === undefined) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'missing_challenge_reason',
        })
      }
      const parentCheckSet = yield* store.findDerivedCheckSetByDigest({
        organizationId: input.organizationId,
        changeRequestKey: input.changeRequestKey,
        digest: input.challengeParentDigest,
      })
      if (Option.isNone(parentCheckSet)) {
        return yield* OracleIntegrityViolationError.make({
          reason: 'challenge_parent_not_found',
        })
      }
    }

    const derivedDigest = Match.value(input.challengeParentDigest).pipe(
      Match.when(undefined, () =>
        computeDerivedCheckSetDigest({
          requirementVersion: input.frozenSet.requirementVersion,
          baseSha: input.frozenSet.baseSha,
          frozenIntentDigest: input.frozenSet.frozenIntentDigest,
        }),
      ),
      Match.orElse((challengeParentDigest) =>
        computeDerivedCheckSetDigest({
          requirementVersion: input.frozenSet.requirementVersion,
          baseSha: input.frozenSet.baseSha,
          frozenIntentDigest: input.frozenSet.frozenIntentDigest,
          challengeParentDigest,
          adaptedBindingsDigest: computeAdaptedBindingsDigest(adaptedBindings),
        }),
      ),
    )

    if (!isChallengeRegeneration) {
      const existing = yield* store.findDerivedCheckSetByDigest({
        organizationId: input.organizationId,
        changeRequestKey: input.changeRequestKey,
        digest: derivedDigest,
      })
      if (Option.isSome(existing)) {
        return {
          checkSet: existing.value,
          reusedExisting: true,
          informationFlow: {
            phase1SawCandidateDiff: false as const,
            phase1SawGitHistory: false as const,
            phase1SawAgentTranscript: false as const,
            phase1SawPrNarrative: false as const,
            phase2SawGitHistory: false as const,
            phase2SawPrNarrative: false as const,
            approvedRequirementVersion: input.frozenSet.requirementVersion,
            baseSha: input.frozenSet.baseSha,
            candidateSha: input.candidateSha,
            candidateTarballSha256: input.candidateTarballSha256,
            frozenIntentDigest: input.frozenSet.frozenIntentDigest,
            derivedCheckSetDigest: existing.value.digest,
            executionSupervisorChannel: true as const,
          },
        }
      }
    }

    const random = yield* SecureRandom.SecureRandom
    const rawId = yield* random.uuidV7()
    const nowMs = yield* Clock.currentTimeMillis
    const optionalParent = Match.value(input.challengeParentDigest).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((challengeParentDigest) => ({ challengeParentDigest })),
    )
    const optionalReason = Match.value(trimmedChallengeReason).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((challengeReason) => ({ challengeReason })),
    )
    const checkSetBase: DerivedCheckSet = {
      checkSetId: DerivedCheckSetId.make(`dcs_${rawId}`),
      digest: derivedDigest,
      requirementVersion: input.frozenSet.requirementVersion,
      baseSha: input.frozenSet.baseSha,
      frozenIntentDigest: input.frozenSet.frozenIntentDigest,
      bindings: adaptedBindings,
      ...optionalParent,
      ...optionalReason,
    }

    const saved = yield* store.saveDerivedCheckSet({
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      checkSet: checkSetBase,
      nowMs,
    })

    return {
      checkSet: saved,
      reusedExisting: false,
      informationFlow: {
        phase1SawCandidateDiff: false as const,
        phase1SawGitHistory: false as const,
        phase1SawAgentTranscript: false as const,
        phase1SawPrNarrative: false as const,
        phase2SawGitHistory: false as const,
        phase2SawPrNarrative: false as const,
        approvedRequirementVersion: input.frozenSet.requirementVersion,
        baseSha: input.frozenSet.baseSha,
        candidateSha: input.candidateSha,
        candidateTarballSha256: input.candidateTarballSha256,
        frozenIntentDigest: input.frozenSet.frozenIntentDigest,
        derivedCheckSetDigest: saved.digest,
        executionSupervisorChannel: true as const,
      },
    }
  }).pipe(
    withObservedSpan('VerifierIndependence.validateAndSealAdaptedCheckSet', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
    }),
  )

export interface JudgeSupervisorExecutionInput {
  readonly checkResults: ReadonlyArray<SupervisorCheckResult>
  readonly canaryResults: ReadonlyArray<CanaryCheckResult>
  readonly assuranceClass?: AssuranceClass
  readonly infeasibleReason?: string
}

/**
 * Deterministic tamper-resistant judging from supervisor channel results
 * (ADR 0012 §1.4 & §1.7):
 * - Any canary check reporting `'pass'` classifies the entire execution as
 *   `'tampered'` (NEVER `'passed'`).
 * - Any canary check reporting `'error'`, or missing canary checks, prevents
 *   `'passed'` (classifies as `'incomplete'`).
 * - Bug-fix regression checks require confirmed `baseOutcome === 'fail'` and
 *   zero flakiness to classify as `'demonstrated'` / `'passed'`.
 * - Defaults assurance class honestly to `'executed_in_candidate_controlled_runtime'`.
 */
export const judgeExecutionFromSupervisor = (
  input: JudgeSupervisorExecutionInput,
): Effect.Effect<JudgedVerificationResult> =>
  Effect.sync(() => {
    const assuranceClass: AssuranceClass = Match.value(
      input.assuranceClass,
    ).pipe(
      Match.when(
        undefined,
        () => 'executed_in_candidate_controlled_runtime' as const,
      ),
      Match.orElse((cls) => cls),
    )

    const trimmedInfeasible = Match.value(input.infeasibleReason).pipe(
      Match.when(undefined, () => undefined),
      Match.orElse((raw) => {
        const trimmed = Str.trim(raw)
        return Match.value(trimmed.length > 0).pipe(
          Match.when(true, () => trimmed),
          Match.when(false, () => undefined),
          Match.exhaustive,
        )
      }),
    )

    const flakyCheckCount = Arr.filter(
      input.checkResults,
      (check) => (check.flakyFailures ?? 0) > 0,
    ).length

    const hasPassingCanary = Arr.some(
      input.canaryResults,
      (canary) => canary.observedOutcome === 'pass',
    )

    if (hasPassingCanary) {
      return {
        outcome: 'tampered' as const,
        assuranceClass,
        tamperDetected: true,
        flakyCheckCount,
        regressionClassification: 'tampered' as const,
        checkResults: input.checkResults,
        canaryResults: input.canaryResults,
      }
    }

    const hasErroredCanary = Arr.some(
      input.canaryResults,
      (canary) => canary.observedOutcome !== 'fail',
    )

    const regressionChecks = Arr.filter(
      input.checkResults,
      (check) => check.isRegressionCheck,
    )

    const anyRegressionPassedOnBase = Arr.some(
      regressionChecks,
      (check) => check.baseOutcome === 'pass',
    )
    const anyRegressionErroredOnBase = Arr.some(
      regressionChecks,
      (check) => check.baseOutcome === 'error',
    )
    const anyRegressionMissingBase = Arr.some(
      regressionChecks,
      (check) =>
        check.baseOutcome === undefined || check.baseOutcome === 'skipped',
    )
    const anyRegressionFlaky = Arr.some(
      regressionChecks,
      (check) => (check.flakyFailures ?? 0) > 0,
    )

    const allFailedOnBaseAndPassedCleanly =
      regressionChecks.length > 0 &&
      Arr.every(
        regressionChecks,
        (check) =>
          check.baseOutcome === 'fail' &&
          check.observedOutcome === 'pass' &&
          (check.flakyFailures ?? 0) === 0,
      )

    const regressionClassification: RegressionClassification | undefined =
      Match.value({
        infeasible: trimmedInfeasible !== undefined,
        hasRegression: regressionChecks.length > 0,
        passedOnBase: anyRegressionPassedOnBase,
        demonstrated: allFailedOnBaseAndPassedCleanly && !hasErroredCanary,
      }).pipe(
        Match.when({ infeasible: true }, () => 'infeasible' as const),
        Match.when(
          { hasRegression: true, passedOnBase: true },
          () => 'not_reproducible_on_base' as const,
        ),
        Match.when(
          { hasRegression: true, demonstrated: true },
          () => 'demonstrated' as const,
        ),
        Match.orElse(() => undefined),
      )

    const anyCheckFailedOrErrored = Arr.some(
      input.checkResults,
      (check) =>
        check.observedOutcome === 'fail' || check.observedOutcome === 'error',
    )
    const anyCheckSkipped = Arr.some(
      input.checkResults,
      (check) => check.observedOutcome === 'skipped',
    )
    const missingCanariesOrChecks =
      input.canaryResults.length === 0 || input.checkResults.length === 0

    const outcome: AttemptOutcome = Match.value({
      failed:
        anyCheckFailedOrErrored ||
        regressionClassification === 'not_reproducible_on_base' ||
        (trimmedInfeasible === undefined && anyRegressionErroredOnBase),
      incomplete:
        missingCanariesOrChecks ||
        hasErroredCanary ||
        anyCheckSkipped ||
        trimmedInfeasible !== undefined ||
        (trimmedInfeasible === undefined &&
          (anyRegressionMissingBase || anyRegressionFlaky)),
    }).pipe(
      Match.when({ failed: true }, () => 'failed' as const),
      Match.when({ incomplete: true }, () => 'incomplete' as const),
      Match.orElse(() => 'passed' as const),
    )

    const optionalRegression = Match.value(regressionClassification).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((value) => ({ regressionClassification: value })),
    )
    const optionalInfeasible = Match.value(trimmedInfeasible).pipe(
      Match.when(undefined, () => ({})),
      Match.orElse((value) => ({ infeasibleReason: value })),
    )
    return {
      outcome,
      assuranceClass,
      tamperDetected: false,
      flakyCheckCount,
      ...optionalRegression,
      ...optionalInfeasible,
      checkResults: input.checkResults,
      canaryResults: input.canaryResults,
    }
  }).pipe(withObservedSpan('VerifierIndependence.judgeExecutionFromSupervisor'))

export interface RecordDerivedCheckChallengeInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly priorCheckSetDigest: Sha256Hex
  readonly priorOutcome: AttemptOutcome
  readonly reason: string
  readonly regeneratedCheckSetDigest: Sha256Hex
  readonly isRegressionCheck: boolean
  readonly regeneratedBaseOutcome?: CheckObservedOutcome
  readonly challengedByUserId: UserId
}

/**
 * Enforces Derived Check Challenge anti-laundering guardrails (ADR 0012 §2.1):
 * - Requires a non-empty reason and distinct prior/regenerated check-set digests.
 * - Verifies both the prior and regenerated check sets exist in storage.
 * - For bug-fix regression checks, requires the regenerated check to still fail
 *   on merge-base so a challenge cannot launder a failing regression into a pass.
 * - Persists permanent append-only challenge lineage and atomically consumes
 *   one bounded challenge round (failing closed if no budget row exists).
 *
 * @stability unstable
 */
export const recordDerivedCheckChallenge = (
  input: RecordDerivedCheckChallengeInput,
): Effect.Effect<
  ChallengeLineageEntry,
  ChallengeValidationError | BudgetDeniedError | StoragePersistenceError,
  VerifierLedgerStore | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    const trimmedReason = Str.trim(input.reason)
    const validationFailure = Match.value({
      emptyReason: trimmedReason.length === 0,
      sameDigest: input.priorCheckSetDigest === input.regeneratedCheckSetDigest,
      regressionNotFailingOnBase:
        input.isRegressionCheck && input.regeneratedBaseOutcome !== 'fail',
    }).pipe(
      Match.when(
        { emptyReason: true },
        () => 'empty_challenge_reason' as const,
      ),
      Match.when(
        { sameDigest: true },
        () => 'identical_check_set_digest' as const,
      ),
      Match.when(
        { regressionNotFailingOnBase: true },
        () => 'regression_check_passes_on_base' as const,
      ),
      Match.orElse(() => undefined),
    )
    if (validationFailure !== undefined) {
      return yield* ChallengeValidationError.make({
        reason: validationFailure,
      })
    }

    const store = yield* VerifierLedgerStore
    const [prior, regenerated] = yield* Effect.all(
      [
        store.findDerivedCheckSetByDigest({
          organizationId: input.organizationId,
          changeRequestKey: input.changeRequestKey,
          digest: input.priorCheckSetDigest,
        }),
        store.findDerivedCheckSetByDigest({
          organizationId: input.organizationId,
          changeRequestKey: input.changeRequestKey,
          digest: input.regeneratedCheckSetDigest,
        }),
      ],
      { concurrency: 2 },
    )
    if (Option.isNone(prior)) {
      return yield* ChallengeValidationError.make({
        reason: 'prior_check_set_not_found',
      })
    }
    if (Option.isNone(regenerated)) {
      return yield* ChallengeValidationError.make({
        reason: 'regenerated_check_set_not_found',
      })
    }

    const random = yield* SecureRandom.SecureRandom
    const rawId = yield* random.uuidV7()
    const nowMs = yield* Clock.currentTimeMillis
    const entry: ChallengeLineageEntry = {
      challengeId: ChallengeId.make(`chl_${rawId}`),
      priorCheckSetDigest: input.priorCheckSetDigest,
      priorOutcome: input.priorOutcome,
      reason: trimmedReason,
      regeneratedCheckSetDigest: input.regeneratedCheckSetDigest,
      challengedByUserId: input.challengedByUserId,
      challengedAtMs: nowMs,
    }

    return yield* store.recordChallengeLineage({
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
      entry,
      nowMs,
    })
  }).pipe(
    withObservedSpan('VerifierIndependence.recordDerivedCheckChallenge', {
      organizationId: input.organizationId,
      changeRequestKey: input.changeRequestKey,
    }),
  )
