import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Redacted from 'effect/Redacted'
import type { StoragePersistenceError } from '@patchplane/domain/errors'
import type {
  AttemptId,
  AuthorizationReceiptId,
  ChangeRequestKey,
  CommitSha,
  OrganizationId,
  SandboxId,
  Sha256Hex,
  VirtualKeyId,
} from '@patchplane/domain/ids'
import type {
  AdaptedCheckBinding,
  CanaryCheckResult,
  Phase1CheckIntent,
  SupervisorCheckResult,
} from '@patchplane/domain/verifier'

export interface Phase1DerivationOutput {
  readonly intents: readonly [Phase1CheckIntent, ...Array<Phase1CheckIntent>]
  readonly phase1SawCandidateDiff: boolean
  readonly phase1SawGitHistory: boolean
  readonly phase1SawAgentTranscript: boolean
  readonly phase1SawPrNarrative: boolean
}

export interface Phase2AdaptationOutput {
  readonly adaptedBindings: ReadonlyArray<AdaptedCheckBinding>
  readonly phase2SawGitHistory: boolean
  readonly phase2SawPrNarrative: boolean
}

export interface IsolatedExecutionOutput {
  readonly canaryResults: ReadonlyArray<CanaryCheckResult>
  readonly checkResults: ReadonlyArray<SupervisorCheckResult>
  readonly activeExecutionMs: number
  readonly untrustedTitle: string
  readonly untrustedSummary: string
}

/**
 * Vendor-agnostic runtime adapter used by `VerificationAttemptWorkflow` to
 * inspect stop/cancellation status, verify `DurableDeferred` authorization
 * receipts in PostgreSQL, and execute Phase-1/Phase-2/isolated-execution steps
 * inside provisioned sandboxes.
 */
export interface AttemptRuntimePortShape {
  /**
   * Checks authoritative PostgreSQL state for whether an attempt has been
   * explicitly stopped or superseded (ADR 0011 §2 / ADR 0012 §3.5).
   */
  readonly isAttemptStoppedOrSuperseded: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly attemptId: AttemptId
  }) => Effect.Effect<boolean, StoragePersistenceError>

  /**
   * Re-verifies a server-issued `authorizationReceiptId` in PostgreSQL before
   * a workflow acts on a human-attested `DurableDeferred` signal or extension
   * activation (ADR 0011 §1 / ADR 0012 §1.1), binding action category and
   * target requirement version.
   */
  readonly verifyAuthorizationReceipt: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly receiptId: AuthorizationReceiptId
    readonly expectedActionKind: 'requirement_approval' | 'extension_activation'
    readonly expectedRequirementVersion: number
  }) => Effect.Effect<boolean, StoragePersistenceError>

  /**
   * Runs Phase-1 intent derivation (base tree + approved requirements ONLY)
   * and Phase-2 adaptation inside the authoring sandbox using the attempt's
   * short-lived virtual metering key.
   */
  readonly derivePhase1Intents: (input: {
    readonly organizationId: OrganizationId
    readonly attemptId: AttemptId
    readonly authoringSandboxId: SandboxId
    readonly virtualKeyId: VirtualKeyId
    readonly virtualKeySecret: Redacted.Redacted
    readonly requirementVersion: number
    readonly baseSha: CommitSha
    readonly baseTarballSha256: Sha256Hex
  }) => Effect.Effect<Phase1DerivationOutput, StoragePersistenceError>

  readonly adaptPhase2Bindings: (input: {
    readonly organizationId: OrganizationId
    readonly attemptId: AttemptId
    readonly authoringSandboxId: SandboxId
    readonly virtualKeyId: VirtualKeyId
    readonly virtualKeySecret: Redacted.Redacted
    readonly frozenIntentDigest: Sha256Hex
    readonly candidateSha: CommitSha
    readonly candidateTarballSha256: Sha256Hex
  }) => Effect.Effect<Phase2AdaptationOutput, StoragePersistenceError>

  /**
   * Executes the verified derived check set + trusted canary checks inside a
   * fresh zero-egress execution sandbox, collecting results strictly over the
   * supervisor channel outside candidate process control (ADR 0012 §1.4).
   */
  readonly executeIsolatedChecks: (input: {
    readonly organizationId: OrganizationId
    readonly attemptId: AttemptId
    readonly executionSandboxId: SandboxId
    readonly derivedCheckSetDigest: Sha256Hex
    readonly baseSha: CommitSha
    readonly candidateSha: CommitSha
    readonly isBugFix: boolean
  }) => Effect.Effect<IsolatedExecutionOutput, StoragePersistenceError>
}

export class AttemptRuntimePort extends Context.Service<
  AttemptRuntimePort,
  AttemptRuntimePortShape
>()('@patchplane/core/ports/AttemptRuntimePort') {}
