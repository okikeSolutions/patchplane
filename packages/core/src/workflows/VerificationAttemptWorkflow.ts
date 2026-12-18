import * as Cause from 'effect/Cause'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Num from 'effect/Number'
import * as Schema from 'effect/Schema'
import * as Activity from 'effect/workflow/Activity'
import * as DurableDeferred from 'effect/workflow/DurableDeferred'
import * as Workflow from 'effect/workflow/Workflow'
import { WorkflowControlError } from '@patchplane/domain/errors'
import {
  AttemptId,
  AttemptOutcome,
  AuthorizationReceiptId,
  ChangeRequestKey,
  CommitSha,
  InstallationId,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
  SandboxId,
  Sha256Hex,
} from '@patchplane/domain/ids'
import {
  InformationFlowManifest,
  JudgedVerificationResult,
} from '@patchplane/domain/verifier'
import { reportDefectIfConfigured } from '@patchplane/observability/DefectReporter'
import { recordAttemptOutcome } from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { AttemptRuntimePort } from '../ports/AttemptRuntimePort.ts'
import { SourceFetchPort } from '../ports/SourceFetchPort.ts'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import {
  resolveTrustedExtensionPin,
  validateTrustedArchiveEntries,
} from '../services/ArchiveAndExtensionGuard.ts'
import { recordActiveExecutionSlice } from '../services/BudgetLedgerService.ts'
import { MeteringGatewayService } from '../services/MeteringGatewayService.ts'
import { projectAndPersistPatchReport } from '../services/PatchReportProjector.ts'
import {
  SandboxSecurityPolicyConfig,
  SandboxSecurityService,
} from '../services/SandboxSecurityService.ts'
import {
  freezePhase1CheckIntents,
  judgeExecutionFromSupervisor,
  validateAndSealAdaptedCheckSet,
} from '../services/VerifierIndependenceService.ts'
import { CleanupSandboxWorkflow } from './CleanupSandboxWorkflow.ts'

/**
 * Reference-only payload for `VerificationAttemptWorkflow` (ADR 0011 §2 / S-06).
 * Contains ONLY opaque IDs, commit SHAs, numeric versions, and receipts —
 * never raw diffs, PR bodies, proposal text, PII, or credentials.
 */
export const VerificationAttemptPayload = Schema.Struct({
  organizationId: OrganizationId,
  installationId: InstallationId,
  repositoryNodeId: RepositoryNodeId,
  pullRequestNumber: PullRequestNumber,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  attemptGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
  requirementVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  baseSha: CommitSha,
  headSha: CommitSha,
  defaultBranchSha: CommitSha,
  extensionPath: Schema.NonEmptyString,
  prHeadModifiedExtension: Schema.Boolean,
  /**
   * Optional server-issued WebAuthn receipt ID for `extension_activation`.
   * Re-verified in PostgreSQL inside an `Activity` (never trusting a raw boolean).
   */
  extensionActivationReceiptId: Schema.optional(AuthorizationReceiptId),
  isBugFix: Schema.Boolean,
  requireApprovalWait: Schema.optional(Schema.Boolean),
  maxInfrastructureRetries: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
})
export type VerificationAttemptPayload = typeof VerificationAttemptPayload.Type

export const VerificationAttemptResult = Schema.Struct({
  attemptId: AttemptId,
  outcome: AttemptOutcome,
  reportVersion: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  reportDigest: Schema.optional(Sha256Hex),
  derivedCheckSetDigest: Schema.optional(Sha256Hex),
  infrastructureRetriesUsed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cleanupDispatchedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type VerificationAttemptResult = typeof VerificationAttemptResult.Type

/**
 * Human-attested durable approval signal (ADR 0011 §1 / S-01).
 * Carries ONLY a server-issued `authorizationReceiptId`, which the workflow
 * re-verifies in PostgreSQL inside an `Activity` before proceeding.
 */
export const HumanApprovalSignalPayload = Schema.Struct({
  authorizationReceiptId: AuthorizationReceiptId,
})
export type HumanApprovalSignalPayload = typeof HumanApprovalSignalPayload.Type

/** @stability unstable */
export const HumanApprovalDeferred = DurableDeferred.make(
  'HumanApprovalSignal',
  {
    success: HumanApprovalSignalPayload,
  },
)

const FetchedRefsSchema = Schema.Struct({
  baseTarballSha256: Sha256Hex,
  candidateTarballSha256: Sha256Hex,
  activeExtensionSha: CommitSha,
})

const AuthoringSealedRefsSchema = Schema.Struct({
  derivedCheckSetDigest: Sha256Hex,
  informationFlow: InformationFlowManifest,
})

const ExecutedAndJudgedSchema = Schema.Struct({
  judged: JudgedVerificationResult,
  activeExecutionMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

const ProjectedReportRefsSchema = Schema.Struct({
  outcome: AttemptOutcome,
  reportVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  reportDigest: Sha256Hex,
})

const scrubDefectToControlError = <A, R>(
  effect: Effect.Effect<A, WorkflowControlError, R>,
): Effect.Effect<A, WorkflowControlError, R> =>
  effect.pipe(
    Effect.catchDefect((defect) =>
      reportDefectIfConfigured({
        operation: 'VerificationAttemptWorkflow.activity',
        cause: Cause.die(defect),
      }).pipe(
        Effect.andThen(
          Effect.fail(
            WorkflowControlError.make({ tag: 'storage_persistence_failed' }),
          ),
        ),
      ),
    ),
  )

/**
 * Durable `VerificationAttemptWorkflow` (ADR 0011 §1-2 / ADR 0012 §1-4).
 *
 * - Strictly reference-only journal payloads, activity results, and fixed
 *   `WorkflowControlError` tags (all defects scrubbed before journal write).
 * - Decomposed into discrete, checkpointed `Activity.make` steps so crashes
 *   never re-run prior phases or double-accumulate active-time budgets.
 * - Registers `Workflow.addFinalizer` immediately on every provisioned sandbox
 *   and for virtual key revocation so `Workflow.interrupt`, defects, and normal
 *   exits ALWAYS dispatch detached `CleanupSandboxWorkflow` (`discard: true, detached: true`).
 * - Preserves deterministic security/oracle/budget errors verbatim on retry.
 *
 * @stability unstable
 */
export const VerificationAttemptWorkflow = Workflow.make(
  'VerificationAttempt',
  {
    payload: VerificationAttemptPayload,
    idempotencyKey: (payload) =>
      `${payload.organizationId}:${payload.attemptId}`,
    success: VerificationAttemptResult,
    error: WorkflowControlError,
  },
)

/** @stability unstable */
export const VerificationAttemptWorkflowLayer =
  VerificationAttemptWorkflow.toLayer(
    Effect.fn('VerificationAttemptWorkflow.execute')(function* (payload) {
      const sourceFetch = yield* SourceFetchPort
      const runtime = yield* AttemptRuntimePort
      const sandboxSecurity = yield* SandboxSecurityService
      const sandboxPolicyConfig = yield* SandboxSecurityPolicyConfig
      const metering = yield* MeteringGatewayService
      const ledgerStore = yield* VerifierLedgerStore
      const secureRandom = yield* SecureRandom.SecureRandom

      const dispatchDetachedCleanup = (sandboxId: SandboxId) =>
        CleanupSandboxWorkflow.execute(
          {
            organizationId: payload.organizationId,
            changeRequestKey: payload.changeRequestKey,
            attemptId: payload.attemptId,
            sandboxId,
          },
          { discard: true, detached: true },
        ).pipe(
          Effect.as(1),
          Effect.catchDefect(() => Effect.succeed(0)),
        )

      // Terminal workflow finalizer: revokes attempt virtual keys on ANY
      // terminal exit (including Workflow.interrupt and defects).
      yield* Workflow.addFinalizer(() =>
        metering
          .revokeAttemptVirtualKeys({
            organizationId: payload.organizationId,
            attemptId: payload.attemptId,
          })
          .pipe(
            Effect.asVoid,
            Effect.catchTag('StoragePersistenceError', () => Effect.void),
            Effect.catchDefect(() => Effect.void),
          ),
      )

      const recordOutcomeActivity = (
        stepName: string,
        outcome: AttemptOutcome,
      ) =>
        Activity.make({
          name: `record-outcome-${stepName}`,
          success: Schema.Void,
          error: WorkflowControlError,
          execute: scrubDefectToControlError(
            recordAttemptOutcome(outcome).pipe(
              Effect.mapError(() =>
                WorkflowControlError.make({
                  tag: 'storage_persistence_failed',
                }),
              ),
            ),
          ),
        })

      const checkStopped = (stepName: string) =>
        Activity.make({
          name: `check-stopped-${stepName}`,
          success: Schema.Boolean,
          error: WorkflowControlError,
          execute: scrubDefectToControlError(
            runtime
              .isAttemptStoppedOrSuperseded({
                organizationId: payload.organizationId,
                changeRequestKey: payload.changeRequestKey,
                attemptId: payload.attemptId,
              })
              .pipe(
                Effect.mapError(() =>
                  WorkflowControlError.make({
                    tag: 'storage_persistence_failed',
                  }),
                ),
              ),
          ),
        })

      const revokeKeysActivity = (stepName: string) =>
        Activity.make({
          name: `revoke-virtual-keys-${stepName}`,
          success: Schema.Void,
          error: WorkflowControlError,
          execute: scrubDefectToControlError(
            metering
              .revokeAttemptVirtualKeys({
                organizationId: payload.organizationId,
                attemptId: payload.attemptId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError(() =>
                  WorkflowControlError.make({
                    tag: 'storage_persistence_failed',
                  }),
                ),
              ),
          ),
        })

      const cancelAttemptCleanly = (input: {
        readonly stepName: string
        readonly retriesUsed: number
        readonly sandboxesToClean: ReadonlyArray<SandboxId>
      }) =>
        Effect.gen(function* () {
          yield* revokeKeysActivity(input.stepName)
          const counts = yield* Effect.forEach(
            input.sandboxesToClean,
            dispatchDetachedCleanup,
            { concurrency: 1 },
          )
          yield* recordOutcomeActivity(input.stepName, 'cancelled')
          return {
            attemptId: payload.attemptId,
            outcome: 'cancelled' as const,
            infrastructureRetriesUsed: input.retriesUsed,
            cleanupDispatchedCount: Num.sumAll(counts),
          }
        })

      if (payload.requireApprovalWait === true) {
        const signal = yield* DurableDeferred.await(HumanApprovalDeferred)
        const receiptValid = yield* Activity.make({
          name: 'verify-human-approval-receipt',
          success: Schema.Boolean,
          error: WorkflowControlError,
          execute: scrubDefectToControlError(
            runtime
              .verifyAuthorizationReceipt({
                organizationId: payload.organizationId,
                changeRequestKey: payload.changeRequestKey,
                receiptId: signal.authorizationReceiptId,
                expectedActionKind: 'requirement_approval',
                expectedRequirementVersion: payload.requirementVersion,
              })
              .pipe(
                Effect.mapError(() =>
                  WorkflowControlError.make({
                    tag: 'storage_persistence_failed',
                  }),
                ),
              ),
          ),
        })
        if (!receiptValid) {
          return yield* WorkflowControlError.make({
            tag: 'authorization_denied',
          })
        }
      }

      const stoppedBeforeFetch = yield* checkStopped('pre-fetch')
      if (stoppedBeforeFetch) {
        return yield* cancelAttemptCleanly({
          stepName: 'pre-fetch',
          retriesUsed: 0,
          sandboxesToClean: [],
        })
      }

      // Re-verify any extension_activation WebAuthn receipt in PostgreSQL
      // rather than trusting an unverified boolean in the workflow payload.
      const extensionApprovedViaWebAuthn = yield* Match.value(
        payload.extensionActivationReceiptId,
      ).pipe(
        Match.when(Match.undefined, () => Effect.succeed(false)),
        Match.orElse((receiptId) =>
          Activity.make({
            name: 'verify-extension-activation-receipt',
            success: Schema.Boolean,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              runtime
                .verifyAuthorizationReceipt({
                  organizationId: payload.organizationId,
                  changeRequestKey: payload.changeRequestKey,
                  receiptId,
                  expectedActionKind: 'extension_activation',
                  expectedRequirementVersion: payload.requirementVersion,
                })
                .pipe(
                  Effect.mapError(() =>
                    WorkflowControlError.make({
                      tag: 'storage_persistence_failed',
                    }),
                  ),
                ),
            ),
          }),
        ),
      )

      // 1. Trusted out-of-sandbox source fetch & default-branch extension pinning (ADR 0012 §1.1-1.2)
      const fetchedRefs = yield* Activity.make({
        name: 'fetch-and-pin-sources',
        success: FetchedRefsSchema,
        error: WorkflowControlError,
        execute: scrubDefectToControlError(
          Effect.gen(function* () {
            const baseFetched = yield* sourceFetch
              .fetchTrustedSourceTree({
                organizationId: payload.organizationId,
                installationId: payload.installationId,
                repositoryNodeId: payload.repositoryNodeId,
                pullRequestNumber: payload.pullRequestNumber,
                commitSha: payload.baseSha,
              })
              .pipe(
                Effect.mapError((err) =>
                  Match.value(err._tag).pipe(
                    Match.when('ArchiveSecurityViolationError', () =>
                      WorkflowControlError.make({
                        tag: 'archive_security_violation',
                      }),
                    ),
                    Match.orElse(() =>
                      WorkflowControlError.make({ tag: 'source_fetch_failed' }),
                    ),
                  ),
                ),
              )
            yield* validateTrustedArchiveEntries({
              commitSha: payload.baseSha,
              tarballSha256: baseFetched.tree.tarballSha256,
              entries: baseFetched.entries,
            }).pipe(
              Effect.mapError(() =>
                WorkflowControlError.make({
                  tag: 'archive_security_violation',
                }),
              ),
            )

            const candidateFetched = yield* sourceFetch
              .fetchTrustedSourceTree({
                organizationId: payload.organizationId,
                installationId: payload.installationId,
                repositoryNodeId: payload.repositoryNodeId,
                pullRequestNumber: payload.pullRequestNumber,
                commitSha: payload.headSha,
              })
              .pipe(
                Effect.mapError((err) =>
                  Match.value(err._tag).pipe(
                    Match.when('ArchiveSecurityViolationError', () =>
                      WorkflowControlError.make({
                        tag: 'archive_security_violation',
                      }),
                    ),
                    Match.orElse(() =>
                      WorkflowControlError.make({ tag: 'source_fetch_failed' }),
                    ),
                  ),
                ),
              )
            yield* validateTrustedArchiveEntries({
              commitSha: payload.headSha,
              tarballSha256: candidateFetched.tree.tarballSha256,
              entries: candidateFetched.entries,
            }).pipe(
              Effect.mapError(() =>
                WorkflowControlError.make({
                  tag: 'archive_security_violation',
                }),
              ),
            )

            const extFetched = yield* sourceFetch
              .fetchTrustedExtensionCandidates({
                organizationId: payload.organizationId,
                installationId: payload.installationId,
                repositoryNodeId: payload.repositoryNodeId,
                defaultBranchSha: payload.defaultBranchSha,
                mergeBaseSha: payload.baseSha,
                extensionPath: payload.extensionPath,
              })
              .pipe(
                Effect.mapError(() =>
                  WorkflowControlError.make({ tag: 'source_fetch_failed' }),
                ),
              )

            const optionalDefaultManifest = Match.value(
              extFetched.defaultBranchManifest,
            ).pipe(
              Match.when(Match.undefined, () => ({})),
              Match.orElse((defaultBranchManifest) => ({
                defaultBranchManifest,
              })),
            )
            const optionalMergeBaseManifest = Match.value(
              extFetched.mergeBaseManifest,
            ).pipe(
              Match.when(Match.undefined, () => ({})),
              Match.orElse((mergeBaseManifest) => ({ mergeBaseManifest })),
            )
            const pinnedExt = yield* resolveTrustedExtensionPin({
              extensionPath: payload.extensionPath,
              ...optionalDefaultManifest,
              ...optionalMergeBaseManifest,
              prHeadModifiedExtension: payload.prHeadModifiedExtension,
              prHeadModificationApprovedViaWebAuthn:
                extensionApprovedViaWebAuthn,
            }).pipe(
              Effect.mapError(() =>
                WorkflowControlError.make({
                  tag: 'extension_resolution_failed',
                }),
              ),
            )

            return {
              baseTarballSha256: baseFetched.tree.tarballSha256,
              candidateTarballSha256: candidateFetched.tree.tarballSha256,
              activeExtensionSha: pinnedExt.activeManifest.sourceCommitSha,
            }
          }).pipe(
            withObservedSpan('VerificationAttemptWorkflow.fetchAndPin', {
              organizationId: payload.organizationId,
              attemptId: payload.attemptId,
            }),
          ),
        ),
      })

      const maxInfraRetries = Num.clamp({ minimum: 0, maximum: 1 })(
        payload.maxInfrastructureRetries ?? 1,
      )

      const runOneAttemptPass = (attemptIndex: number) =>
        Effect.gen(function* () {
          const stoppedBeforeAuthor = yield* checkStopped(
            `pre-author-${attemptIndex}`,
          )
          if (stoppedBeforeAuthor) {
            return {
              kind: 'cancelled' as const,
              sandboxes: [] as ReadonlyArray<SandboxId>,
            }
          }

          // 2. Provision authoring sandbox (metering gateway egress only) + register Workflow.addFinalizer
          const authoringSandboxId = yield* Activity.make({
            name: `provision-authoring-sandbox-${attemptIndex}`,
            success: SandboxId,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              sandboxSecurity
                .provisionIsolatedSandbox({
                  organizationId: payload.organizationId,
                  changeRequestKey: payload.changeRequestKey,
                  attemptId: payload.attemptId,
                  role: 'authoring',
                  egressPolicy: {
                    role: 'authoring',
                    mode: 'allowlist',
                    allowedHosts: [
                      sandboxPolicyConfig.egressContext.meteringGatewayHost,
                    ],
                  },
                })
                .pipe(
                  Effect.mapBoth({
                    onSuccess: (rec) => rec.sandboxId,
                    onFailure: (err) =>
                      Match.value(err._tag).pipe(
                        Match.when('SandboxSecurityError', () =>
                          WorkflowControlError.make({
                            tag: 'sandbox_security_violation',
                          }),
                        ),
                        Match.orElse(() =>
                          WorkflowControlError.make({
                            tag: 'storage_persistence_failed',
                          }),
                        ),
                      ),
                  }),
                ),
            ),
          })
          yield* Workflow.addFinalizer(() =>
            dispatchDetachedCleanup(authoringSandboxId).pipe(Effect.asVoid),
          )

          // 3. Provision fresh zero-egress execution sandbox (`networkBlockAll: true`) + register Workflow.addFinalizer
          const executionSandboxId = yield* Activity.make({
            name: `provision-execution-sandbox-${attemptIndex}`,
            success: SandboxId,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              sandboxSecurity
                .provisionIsolatedSandbox({
                  organizationId: payload.organizationId,
                  changeRequestKey: payload.changeRequestKey,
                  attemptId: payload.attemptId,
                  role: 'execution',
                  egressPolicy: {
                    role: 'execution',
                    mode: 'block_all',
                    allowedHosts: [],
                  },
                })
                .pipe(
                  Effect.mapBoth({
                    onSuccess: (rec) => rec.sandboxId,
                    onFailure: (err) =>
                      Match.value(err._tag).pipe(
                        Match.when('SandboxSecurityError', () =>
                          WorkflowControlError.make({
                            tag: 'sandbox_security_violation',
                          }),
                        ),
                        Match.orElse(() =>
                          WorkflowControlError.make({
                            tag: 'storage_persistence_failed',
                          }),
                        ),
                      ),
                  }),
                ),
            ),
          })
          yield* Workflow.addFinalizer(() =>
            dispatchDetachedCleanup(executionSandboxId).pipe(Effect.asVoid),
          )

          const passSandboxes: ReadonlyArray<SandboxId> = [
            authoringSandboxId,
            executionSandboxId,
          ]

          const stoppedBeforeExec = yield* checkStopped(
            `pre-exec-${attemptIndex}`,
          )
          if (stoppedBeforeExec) {
            return {
              kind: 'cancelled' as const,
              sandboxes: passSandboxes,
            }
          }

          // 4A. Checkpointed authoring activity: Phase-1 freeze + Phase-2 adapt & seal
          //     Virtual key is ALWAYS revoked via Effect.ensuring on any exit.
          const sealedRefs = yield* Activity.make({
            name: `author-and-seal-checks-${attemptIndex}`,
            success: AuthoringSealedRefsSchema,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              Effect.gen(function* () {
                const issuedKey = yield* metering
                  .issueAttemptVirtualKey({
                    organizationId: payload.organizationId,
                    changeRequestKey: payload.changeRequestKey,
                    attemptId: payload.attemptId,
                  })
                  .pipe(
                    Effect.mapError(() =>
                      WorkflowControlError.make({
                        tag: 'storage_persistence_failed',
                      }),
                    ),
                  )

                return yield* Effect.gen(function* () {
                  const phase1Raw = yield* runtime
                    .derivePhase1Intents({
                      organizationId: payload.organizationId,
                      attemptId: payload.attemptId,
                      authoringSandboxId,
                      virtualKeyId: issuedKey.record.virtualKeyId,
                      virtualKeySecret: issuedKey.secret,
                      requirementVersion: payload.requirementVersion,
                      baseSha: payload.baseSha,
                      baseTarballSha256: fetchedRefs.baseTarballSha256,
                    })
                    .pipe(
                      Effect.mapError(() =>
                        WorkflowControlError.make({
                          tag: 'storage_persistence_failed',
                        }),
                      ),
                    )

                  const frozenSet = yield* freezePhase1CheckIntents({
                    requirementVersion: payload.requirementVersion,
                    baseSha: payload.baseSha,
                    intents: phase1Raw.intents,
                    sawCandidateDiff: phase1Raw.phase1SawCandidateDiff,
                    sawGitHistory: phase1Raw.phase1SawGitHistory,
                    sawAgentTranscript: phase1Raw.phase1SawAgentTranscript,
                    sawPrNarrative: phase1Raw.phase1SawPrNarrative,
                  }).pipe(
                    Effect.mapError(() =>
                      WorkflowControlError.make({
                        tag: 'oracle_integrity_violation',
                      }),
                    ),
                  )

                  const phase2Raw = yield* runtime
                    .adaptPhase2Bindings({
                      organizationId: payload.organizationId,
                      attemptId: payload.attemptId,
                      authoringSandboxId,
                      virtualKeyId: issuedKey.record.virtualKeyId,
                      virtualKeySecret: issuedKey.secret,
                      frozenIntentDigest: frozenSet.frozenIntentDigest,
                      candidateSha: payload.headSha,
                      candidateTarballSha256:
                        fetchedRefs.candidateTarballSha256,
                    })
                    .pipe(
                      Effect.mapError(() =>
                        WorkflowControlError.make({
                          tag: 'storage_persistence_failed',
                        }),
                      ),
                    )

                  const sealed = yield* validateAndSealAdaptedCheckSet({
                    organizationId: payload.organizationId,
                    changeRequestKey: payload.changeRequestKey,
                    frozenSet,
                    adaptedBindings: phase2Raw.adaptedBindings,
                    candidateSha: payload.headSha,
                    candidateTarballSha256: fetchedRefs.candidateTarballSha256,
                    phase2SawGitHistory: phase2Raw.phase2SawGitHistory,
                    phase2SawPrNarrative: phase2Raw.phase2SawPrNarrative,
                  }).pipe(
                    Effect.provideService(VerifierLedgerStore, ledgerStore),
                    Effect.provideService(
                      SecureRandom.SecureRandom,
                      secureRandom,
                    ),
                    Effect.mapError((err) =>
                      Match.value(err._tag).pipe(
                        Match.when('OracleIntegrityViolationError', () =>
                          WorkflowControlError.make({
                            tag: 'oracle_integrity_violation',
                          }),
                        ),
                        Match.orElse(() =>
                          WorkflowControlError.make({
                            tag: 'storage_persistence_failed',
                          }),
                        ),
                      ),
                    ),
                  )

                  return {
                    derivedCheckSetDigest: sealed.checkSet.digest,
                    informationFlow: sealed.informationFlow,
                  }
                }).pipe(
                  Effect.ensuring(
                    metering
                      .revokeAttemptVirtualKeys({
                        organizationId: payload.organizationId,
                        attemptId: payload.attemptId,
                      })
                      .pipe(Effect.ignore),
                  ),
                )
              }).pipe(
                withObservedSpan('VerificationAttemptWorkflow.authorAndSeal', {
                  organizationId: payload.organizationId,
                  attemptId: payload.attemptId,
                }),
              ),
            ),
          })

          // Authoring sandbox is no longer needed; check Stop before isolated execution.
          const stoppedAfterAuthor = yield* checkStopped(
            `post-author-${attemptIndex}`,
          )
          if (stoppedAfterAuthor) {
            return {
              kind: 'cancelled' as const,
              sandboxes: passSandboxes,
            }
          }

          // 4B. Checkpointed isolated execution & tamper-resistant supervisor judging
          const executed = yield* Activity.make({
            name: `execute-and-judge-${attemptIndex}`,
            success: ExecutedAndJudgedSchema,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              Effect.gen(function* () {
                const execOutput = yield* runtime
                  .executeIsolatedChecks({
                    organizationId: payload.organizationId,
                    attemptId: payload.attemptId,
                    executionSandboxId,
                    derivedCheckSetDigest: sealedRefs.derivedCheckSetDigest,
                    baseSha: payload.baseSha,
                    candidateSha: payload.headSha,
                    isBugFix: payload.isBugFix,
                  })
                  .pipe(
                    Effect.mapError(() =>
                      WorkflowControlError.make({
                        tag: 'storage_persistence_failed',
                      }),
                    ),
                  )

                const judged = yield* judgeExecutionFromSupervisor({
                  checkResults: execOutput.checkResults,
                  canaryResults: execOutput.canaryResults,
                })

                return {
                  judged,
                  activeExecutionMs: execOutput.activeExecutionMs,
                }
              }).pipe(
                withObservedSpan(
                  'VerificationAttemptWorkflow.executeAndJudge',
                  {
                    organizationId: payload.organizationId,
                    attemptId: payload.attemptId,
                  },
                ),
              ),
            ),
          })

          // 4C. Separate checkpointed active-time accumulation so report projection
          //     retries never double-charge active execution time (ADR 0012 §3.4).
          yield* Activity.make({
            name: `accumulate-active-time-${attemptIndex}`,
            success: Schema.Void,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              recordActiveExecutionSlice({
                organizationId: payload.organizationId,
                changeRequestKey: payload.changeRequestKey,
                deltaActiveMs: executed.activeExecutionMs,
              }).pipe(
                Effect.provideService(VerifierLedgerStore, ledgerStore),
                Effect.asVoid,
                Effect.mapError((err) =>
                  Match.value(err._tag).pipe(
                    Match.when('BudgetDeniedError', () =>
                      WorkflowControlError.make({ tag: 'budget_denied' }),
                    ),
                    Match.orElse(() =>
                      WorkflowControlError.make({
                        tag: 'storage_persistence_failed',
                      }),
                    ),
                  ),
                ),
              ),
            ),
          })

          // 4D. Separate checkpointed deterministic Patch Report projection (reference-only journal exit)
          const projected = yield* Activity.make({
            name: `project-patch-report-${attemptIndex}`,
            success: ProjectedReportRefsSchema,
            error: WorkflowControlError,
            execute: scrubDefectToControlError(
              projectAndPersistPatchReport({
                organizationId: payload.organizationId,
                changeRequestKey: payload.changeRequestKey,
                attemptId: payload.attemptId,
                attemptGeneration: payload.attemptGeneration,
                headSha: payload.headSha,
                tarballSha256: fetchedRefs.candidateTarballSha256,
                judged: executed.judged,
                waivedRequirementsCount: 0,
                derivedCheckSetDigest: sealedRefs.derivedCheckSetDigest,
                informationFlow: sealedRefs.informationFlow,
                untrustedTitle: `attempt:${payload.attemptId}`,
                untrustedSummary: `outcome:${executed.judged.outcome}`,
              }).pipe(
                Effect.provideService(VerifierLedgerStore, ledgerStore),
                Effect.provideService(SecureRandom.SecureRandom, secureRandom),
                Effect.mapBoth({
                  onSuccess: (report) => ({
                    outcome: report.outcome,
                    reportVersion: report.reportVersion,
                    reportDigest: report.contentDigest,
                  }),
                  onFailure: () =>
                    WorkflowControlError.make({
                      tag: 'storage_persistence_failed',
                    }),
                }),
              ),
            ),
          })

          return {
            kind: 'completed' as const,
            sandboxes: passSandboxes,
            stepResult: {
              ...projected,
              derivedCheckSetDigest: sealedRefs.derivedCheckSetDigest,
            },
          }
        })

      const firstPass = yield* runOneAttemptPass(0).pipe(
        Effect.map((ok) => ({ ok: true as const, value: ok })),
        Effect.catchTag('WorkflowControlError', (error) =>
          Effect.succeed({ ok: false as const, error }),
        ),
      )

      if (firstPass.ok) {
        if (firstPass.value.kind === 'cancelled') {
          return yield* cancelAttemptCleanly({
            stepName: 'pass-0',
            retriesUsed: 0,
            sandboxesToClean: firstPass.value.sandboxes,
          })
        }
        const counts = yield* Effect.forEach(
          firstPass.value.sandboxes,
          dispatchDetachedCleanup,
          { concurrency: 1 },
        )
        yield* recordOutcomeActivity(
          'pass-0',
          firstPass.value.stepResult.outcome,
        )
        return {
          attemptId: payload.attemptId,
          outcome: firstPass.value.stepResult.outcome,
          reportVersion: firstPass.value.stepResult.reportVersion,
          reportDigest: firstPass.value.stepResult.reportDigest,
          derivedCheckSetDigest:
            firstPass.value.stepResult.derivedCheckSetDigest,
          infrastructureRetriesUsed: 0,
          cleanupDispatchedCount: Num.sumAll(counts),
        }
      }

      const isRetryableInfraError =
        firstPass.error.tag === 'storage_persistence_failed'
      if (!isRetryableInfraError || maxInfraRetries < 1) {
        return yield* firstPass.error
      }

      const retryPass = yield* runOneAttemptPass(1).pipe(
        Effect.map((ok) => ({ ok: true as const, value: ok })),
        Effect.catchTag('WorkflowControlError', (error) =>
          Effect.succeed({ ok: false as const, error }),
        ),
      )

      if (retryPass.ok) {
        if (retryPass.value.kind === 'cancelled') {
          return yield* cancelAttemptCleanly({
            stepName: 'pass-1',
            retriesUsed: 1,
            sandboxesToClean: retryPass.value.sandboxes,
          })
        }
        const counts = yield* Effect.forEach(
          retryPass.value.sandboxes,
          dispatchDetachedCleanup,
          { concurrency: 1 },
        )
        yield* recordOutcomeActivity(
          'pass-1',
          retryPass.value.stepResult.outcome,
        )
        return {
          attemptId: payload.attemptId,
          outcome: retryPass.value.stepResult.outcome,
          reportVersion: retryPass.value.stepResult.reportVersion,
          reportDigest: retryPass.value.stepResult.reportDigest,
          derivedCheckSetDigest:
            retryPass.value.stepResult.derivedCheckSetDigest,
          infrastructureRetriesUsed: 1,
          cleanupDispatchedCount: Num.sumAll(counts),
        }
      }

      // Preserve deterministic security/budget/oracle errors verbatim; only map
      // repeated transient infrastructure errors to infrastructure_retry_exhausted.
      if (retryPass.error.tag === 'storage_persistence_failed') {
        return yield* WorkflowControlError.make({
          tag: 'infrastructure_retry_exhausted',
        })
      }
      return yield* retryPass.error
    }),
  )
