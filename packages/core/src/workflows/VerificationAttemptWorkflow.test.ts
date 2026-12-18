import { describe, expect, layer } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as PersistedQueue from 'effect/persistence/PersistedQueue'
import * as Ref from 'effect/Ref'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import * as TestClock from 'effect/testing/TestClock'
import * as DurableDeferred from 'effect/workflow/DurableDeferred'
import * as WorkflowEngine from 'effect/workflow/WorkflowEngine'
import { sha256Hex } from '@patchplane/domain/authority'
import { DEFAULT_BUDGET_POLICY } from '@patchplane/domain/budget'
import {
  SandboxSecurityError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  AttemptId,
  AuthorizationReceiptId,
  ChangeRequestKey,
  CheckIntentId,
  CommitSha,
  InstallationId,
  OrganizationId,
  PullRequestNumber,
  QueueEntryId,
  RepositoryNodeId,
  SandboxId,
} from '@patchplane/domain/ids'
import type { SandboxRecord } from '@patchplane/domain/sandbox'
import { runEffectScenario } from '@patchplane/testing'
import {
  AttemptRuntimePort,
  type AttemptRuntimePortShape,
} from '../ports/AttemptRuntimePort.ts'
import {
  MeteringStateStore,
  MeteringUpstreamPort,
} from '../ports/MeteringGatewayPort.ts'
import {
  SandboxProviderPort,
  type SandboxProviderPortShape,
} from '../ports/SandboxProviderPort.ts'
import { SourceFetchPort } from '../ports/SourceFetchPort.ts'
import { VerifierLedgerStore } from '../ports/VerifierLedgerStore.ts'
import { WorkflowQueueLedgerPort } from '../ports/WorkflowQueueLedgerPort.ts'
import { initializeChangeRequestBudget } from '../services/BudgetLedgerService.ts'
import { MeteringGatewayServiceLive } from '../services/MeteringGatewayService.ts'
import { makeHardenedVerificationQueue } from '../services/QueueDeadLetterService.ts'
import {
  SandboxSecurityPolicyConfig,
  SandboxSecurityServiceLive,
} from '../services/SandboxSecurityService.ts'
import {
  makeInMemoryMeteringStateStore,
  makeInMemoryWorkflowQueueLedger,
} from '../testing/InMemoryExecutionStores.ts'
import { makeInMemoryVerifierLedgerStore } from '../testing/InMemoryVerifierLedgerStore.ts'
import {
  CleanupSandboxWorkflow,
  CleanupSandboxWorkflowLayer,
} from './CleanupSandboxWorkflow.ts'
import {
  HumanApprovalDeferred,
  VerificationAttemptWorkflow,
  VerificationAttemptWorkflowLayer,
} from './VerificationAttemptWorkflow.ts'

const ORG_ID = OrganizationId.make('org_wf')
const INSTALL_ID = InstallationId.make('101')
const REPO_NODE = RepositoryNodeId.make('R_wf_repo')
const PR_NUM = PullRequestNumber.make(42)
const CR_KEY = ChangeRequestKey.make('org_wf:101:R_wf_repo:42')
const BASE_SHA = CommitSha.make(Str.repeat(40)('a'))
const HEAD_SHA = CommitSha.make(Str.repeat(40)('b'))
const DEFAULT_SHA = CommitSha.make(Str.repeat(40)('c'))

const makeWorkflowTestHarness = (options?: {
  readonly stoppedOnCall?: number
  readonly validReceiptId?: AuthorizationReceiptId
  readonly failCleanup?: boolean
}) =>
  Effect.gen(function* () {
    const verifierHandle = yield* makeInMemoryVerifierLedgerStore
    const meteringStoreHandle = yield* makeInMemoryMeteringStateStore
    const queueLedgerHandle = yield* makeInMemoryWorkflowQueueLedger

    yield* initializeChangeRequestBudget({
      organizationId: ORG_ID,
      installationId: INSTALL_ID,
      changeRequestKey: CR_KEY,
      prTrustOrigin: 'same_repo_member',
      policy: DEFAULT_BUDGET_POLICY,
    }).pipe(Effect.provideService(VerifierLedgerStore, verifierHandle.store))

    const sandboxSeqRef = yield* Ref.make(0)
    const createdSandboxesRef = yield* Ref.make<ReadonlyArray<SandboxRecord>>(
      [],
    )
    const deletedSandboxesRef = yield* Ref.make<ReadonlyArray<SandboxId>>([])
    const stopCheckCountRef = yield* Ref.make(0)

    const sandboxProvider: SandboxProviderPortShape = {
      providerName: 'workflow-mock-sandbox',
      createIsolatedSandbox: (input) =>
        Ref.modify(sandboxSeqRef, (n) => [n + 1, n + 1] as const).pipe(
          Effect.flatMap((seq) => {
            const record: SandboxRecord = {
              sandboxId: SandboxId.make(`sbx_wf_${seq}`),
              provider: 'workflow-mock-sandbox',
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              attemptId: input.attemptId,
              role: input.role,
              rawState: 'started',
              publicAccess: false,
              ttlSeconds: input.ttlSeconds,
              autoDeleteInterval: 0,
              networkBlockAll: input.egressPolicy.mode === 'block_all',
              labels: input.labels,
              createdAtMs: 1_700_000_000_000,
            }
            return Ref.update(createdSandboxesRef, (arr) => [
              ...arr,
              record,
            ]).pipe(Effect.as(record))
          }),
        ),
      exec: () =>
        Effect.succeed({
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          durationMs: 5,
        }),
      writeFiles: () => Effect.void,
      readRawState: () =>
        Effect.succeed(
          Match.value(options?.failCleanup === true).pipe(
            Match.when(true, () => 'destroying' as const),
            Match.when(false, () => 'destroyed' as const),
            Match.exhaustive,
          ),
        ),
      deleteAndConfirmRawState: (sandboxId) =>
        Ref.update(deletedSandboxesRef, (arr) => [...arr, sandboxId]).pipe(
          Effect.andThen(
            Match.value(options?.failCleanup === true).pipe(
              Match.when(true, () =>
                Effect.fail(
                  SandboxSecurityError.make({
                    reason: 'deletion_unconfirmed',
                    sandboxId,
                    detail: 'destroying',
                  }),
                ),
              ),
              Match.when(false, () =>
                Effect.succeed({ confirmedState: 'destroyed' as const }),
              ),
              Match.exhaustive,
            ),
          ),
        ),
      listByOwnerLabelsWithoutSnapshotFilter: () => Effect.succeed([]),
    }

    const runtimePort: AttemptRuntimePortShape = {
      isAttemptStoppedOrSuperseded: () =>
        Ref.modify(stopCheckCountRef, (n) => [n + 1, n + 1] as const).pipe(
          Effect.map(
            (call) =>
              options?.stoppedOnCall !== undefined &&
              call >= options.stoppedOnCall,
          ),
        ),
      verifyAuthorizationReceipt: ({ receiptId, expectedActionKind }) =>
        Effect.succeed(
          options?.validReceiptId !== undefined &&
            receiptId === options.validReceiptId &&
            expectedActionKind === 'requirement_approval',
        ),
      derivePhase1Intents: () =>
        Effect.succeed({
          intents: [
            {
              intentId: CheckIntentId.make('intent_tz'),
              requirementVersion: 1,
              title: 'Verify +05:00 offset',
              isRegressionCheck: false,
              oracles: [
                {
                  oracleId: 'oracle_1',
                  kind: 'equals' as const,
                  expectedValueDigest: sha256Hex('+05:00'),
                  isNegativeControl: false,
                },
              ],
            },
          ],
          phase1SawCandidateDiff: false,
          phase1SawGitHistory: false,
          phase1SawAgentTranscript: false,
          phase1SawPrNarrative: false,
        }),
      adaptPhase2Bindings: () =>
        Effect.succeed({
          adaptedBindings: [
            {
              intentId: CheckIntentId.make('intent_tz'),
              targetPath: 'tests/tz.test.ts',
              entrypoint: 'testTimezoneOffset',
              preservedOracles: [
                {
                  oracleId: 'oracle_1',
                  kind: 'equals' as const,
                  expectedValueDigest: sha256Hex('+05:00'),
                  isNegativeControl: false,
                },
              ],
              sourceCodeDigest: sha256Hex('test-tz-v1'),
            },
          ],
          phase2SawGitHistory: false,
          phase2SawPrNarrative: false,
        }),
      executeIsolatedChecks: () =>
        Effect.succeed({
          canaryResults: [
            {
              canaryId: 'canary_must_fail',
              expectedOutcome: 'fail' as const,
              observedOutcome: 'fail' as const,
            },
          ],
          checkResults: [
            {
              intentId: CheckIntentId.make('intent_tz'),
              observedOutcome: 'pass' as const,
              isRegressionCheck: false,
              artifactDigests: [],
            },
          ],
          activeExecutionMs: 1_200,
          untrustedTitle: 'Add timezone offset formatting',
          untrustedSummary: 'Formats +05:00 cleanly',
        }),
    }

    const sourceFetchLayer = Layer.succeed(SourceFetchPort, {
      fetchTrustedSourceTree: ({ commitSha }) =>
        Effect.succeed({
          tree: {
            commitSha,
            tarballSha256: sha256Hex(`tarball-${commitSha}`),
            fileCount: 1,
            totalBytes: 128,
            hasGitDirectory: false as const,
            prNarrativeExcluded: true as const,
          },
          entries: [
            { path: 'src/app.ts', kind: 'file' as const, byteSize: 128 },
          ],
        }),
      fetchTrustedExtensionCandidates: ({ defaultBranchSha, extensionPath }) =>
        Effect.succeed({
          defaultBranchManifest: {
            extensionPath,
            sourceOrigin: 'default_branch' as const,
            sourceCommitSha: defaultBranchSha,
            contentSha256: sha256Hex(`ext-${defaultBranchSha}`),
          },
        }),
    })

    const policyConfigLayer = Layer.succeed(SandboxSecurityPolicyConfig, {
      egressContext: {
        meteringGatewayHost: 'metering.patchplane.example',
        pinnedPackageMirrorHosts: ['registry.npmjs.org'],
        controlPlaneHosts: ['control.patchplane.example'],
      },
      defaultTtlSeconds: 900,
    })

    const sandboxSecurityLayer = SandboxSecurityServiceLive.pipe(
      Layer.provide(Layer.succeed(SandboxProviderPort, sandboxProvider)),
      Layer.provide(
        Layer.succeed(WorkflowQueueLedgerPort, queueLedgerHandle.store),
      ),
      Layer.provide(policyConfigLayer),
    )

    const meteringLayer = MeteringGatewayServiceLive.pipe(
      Layer.provide(
        Layer.succeed(MeteringStateStore, meteringStoreHandle.store),
      ),
      Layer.provide(
        Layer.succeed(MeteringUpstreamPort, {
          invokeModelWithVirtualKey: () =>
            Effect.succeed({
              outcome: 'completed' as const,
              confirmedActualMicroCents: 100,
              outputSummaryDigest: sha256Hex('llm'),
            }),
        }),
      ),
      Layer.provide(Layer.succeed(VerifierLedgerStore, verifierHandle.store)),
      Layer.provide(SecureRandom.layerWebCrypto),
    )

    const workflowEnv = Layer.mergeAll(
      WorkflowEngine.layerMemory,
      sourceFetchLayer,
      Layer.succeed(AttemptRuntimePort, runtimePort),
      sandboxSecurityLayer,
      policyConfigLayer,
      meteringLayer,
      Layer.succeed(VerifierLedgerStore, verifierHandle.store),
      Layer.succeed(WorkflowQueueLedgerPort, queueLedgerHandle.store),
      SecureRandom.layerWebCrypto,
    )

    const services = yield* Layer.build(
      Layer.mergeAll(
        CleanupSandboxWorkflowLayer,
        VerificationAttemptWorkflowLayer,
      ).pipe(Layer.provideMerge(workflowEnv)),
    )

    return {
      services,
      createdSandboxesRef,
      deletedSandboxesRef,
      verifierHandle,
      queueLedgerHandle,
    }
  })

class SimulatedQueueFailure extends Schema.TaggedError<
  SimulatedQueueFailure,
  { readonly brand: unique symbol }
>()('SimulatedQueueFailure', {
  reason: Schema.NonEmptyString,
}) {}

describe('Phase 2B Durable Workflows & Hardened PersistedQueue Scenarios', () => {
  layer(SecureRandom.layerWebCrypto)((it) => {
    it.effect(
      'Given a valid candidate and approved requirements, When VerificationAttemptWorkflow runs end-to-end, Then it provisions separate authoring (metering-only) and execution (networkBlockAll: true) sandboxes, projects a deterministic Patch Report, and dispatches detached CleanupSandboxWorkflow verified via poll',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const harness = yield* given(
              'a registered VerificationAttemptWorkflow + CleanupSandboxWorkflow harness on WorkflowEngine.layerMemory',
              makeWorkflowTestHarness(),
            )

            const outcome = yield* when(
              'VerificationAttemptWorkflow executes for attempt att_happy_1',
              Effect.gen(function* () {
                const attemptId = AttemptId.make('att_happy_1')
                const result = yield* VerificationAttemptWorkflow.execute({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  repositoryNodeId: REPO_NODE,
                  pullRequestNumber: PR_NUM,
                  changeRequestKey: CR_KEY,
                  attemptId,
                  attemptGeneration: 1,
                  requirementVersion: 1,
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA,
                  defaultBranchSha: DEFAULT_SHA,
                  extensionPath: '.patchplane/checks.json',
                  prHeadModifiedExtension: false,
                  isBugFix: false,
                })
                const created = yield* Ref.get(harness.createdSandboxesRef)
                // Verify detached CleanupSandboxWorkflow was ACTUALLY dispatched by polling its execution ID
                const cleanupPolls = yield* Effect.forEach(
                  created,
                  (sbx) =>
                    CleanupSandboxWorkflow.executionId({
                      organizationId: ORG_ID,
                      changeRequestKey: CR_KEY,
                      attemptId,
                      sandboxId: sbx.sandboxId,
                    }).pipe(
                      Effect.flatMap((execId) =>
                        CleanupSandboxWorkflow.poll(execId),
                      ),
                    ),
                  { concurrency: 1 },
                )
                return { result, created, cleanupPolls }
              }).pipe(Effect.provide(harness.services)),
            )

            yield* then(
              'attempt passes with a persisted Patch Report digest, execution sandbox enforces networkBlockAll: true, and detached cleanup executions exist in WorkflowEngine',
              Effect.sync(() => {
                expect(outcome.result.outcome).toBe('passed')
                expect(outcome.result.reportVersion).toBe(1)
                expect(outcome.result.reportDigest).toBeDefined()
                expect(outcome.result.derivedCheckSetDigest).toBeDefined()
                expect(outcome.result.infrastructureRetriesUsed).toBe(0)
                expect(outcome.result.cleanupDispatchedCount).toBe(2)
                expect(outcome.created.length).toBe(2)
                expect(outcome.created[0]?.role).toBe('authoring')
                expect(outcome.created[0]?.networkBlockAll).toBe(false)
                expect(outcome.created[1]?.role).toBe('execution')
                expect(outcome.created[1]?.networkBlockAll).toBe(true)
                expect(Arr.every(outcome.cleanupPolls, Option.isSome)).toBe(
                  true,
                )
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a sandbox stuck in destroying state during cleanup, When CleanupSandboxWorkflow runs, Then it quarantines the sandbox in the Postgres ledger',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const harness = yield* given(
              'a workflow harness whose sandbox provider reports destroying on delete readback',
              makeWorkflowTestHarness({ failCleanup: true }),
            )

            const outcome = yield* when(
              'CleanupSandboxWorkflow executes for sandbox sbx_stuck_wf',
              Effect.gen(function* () {
                const sandboxId = SandboxId.make('sbx_stuck_wf')
                const res = yield* CleanupSandboxWorkflow.execute({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: AttemptId.make('att_quarantine'),
                  sandboxId,
                })
                const quarantined =
                  yield* harness.queueLedgerHandle.store.listQuarantinedSandboxes(
                    { organizationId: ORG_ID },
                  )
                return { res, quarantined }
              }).pipe(Effect.provide(harness.services)),
            )

            yield* then(
              'cleanup reports quarantined and persists the quarantine record',
              Effect.sync(() => {
                expect(outcome.res.status).toBe('quarantined')
                expect(outcome.quarantined.length).toBe(1)
                expect(outcome.quarantined[0]?.lastObservedState).toBe(
                  'destroying',
                )
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given an explicit Stop signal arriving mid-attempt after sandboxes are provisioned, When VerificationAttemptWorkflow checks stop state, Then it maps cleanly to cancelled with zero infrastructure retries consumed and dispatches sandbox cleanup',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const harness = yield* given(
              'a workflow harness where Stop activates right before execution (call 3)',
              makeWorkflowTestHarness({ stoppedOnCall: 3 }),
            )

            const outcome = yield* when(
              'VerificationAttemptWorkflow runs for attempt att_stop_1',
              VerificationAttemptWorkflow.execute({
                organizationId: ORG_ID,
                installationId: INSTALL_ID,
                repositoryNodeId: REPO_NODE,
                pullRequestNumber: PR_NUM,
                changeRequestKey: CR_KEY,
                attemptId: AttemptId.make('att_stop_1'),
                attemptGeneration: 1,
                requirementVersion: 1,
                baseSha: BASE_SHA,
                headSha: HEAD_SHA,
                defaultBranchSha: DEFAULT_SHA,
                extensionPath: '.patchplane/checks.json',
                prHeadModifiedExtension: false,
                isBugFix: false,
              }).pipe(Effect.provide(harness.services)),
            )

            yield* then(
              'workflow completes with outcome cancelled, zero retries used, and cleanup dispatched for all provisioned sandboxes',
              Effect.sync(() => {
                expect(outcome.outcome).toBe('cancelled')
                expect(outcome.infrastructureRetriesUsed).toBe(0)
                expect(outcome.cleanupDispatchedCount).toBe(2)
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a VerificationAttemptWorkflow waiting on a human-attested DurableDeferred signal, When completed with a forged receipt vs a valid server-issued authorizationReceiptId, Then the forged receipt is denied and the valid receipt resumes the attempt to passed',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const validReceipt = AuthorizationReceiptId.make('rcpt_valid_01')
            const forgedReceipt = AuthorizationReceiptId.make('rcpt_forged_99')
            const harness = yield* given(
              'a workflow harness recognizing only rcpt_valid_01 in PostgreSQL',
              makeWorkflowTestHarness({ validReceiptId: validReceipt }),
            )

            const outcome = yield* when(
              'one workflow receives a forged receipt and another receives the verified receipt',
              Effect.gen(function* () {
                const forgedPayload = {
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  repositoryNodeId: REPO_NODE,
                  pullRequestNumber: PR_NUM,
                  changeRequestKey: CR_KEY,
                  attemptId: AttemptId.make('att_forged_sig'),
                  attemptGeneration: 1,
                  requirementVersion: 1,
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA,
                  defaultBranchSha: DEFAULT_SHA,
                  extensionPath: '.patchplane/checks.json',
                  prHeadModifiedExtension: false,
                  isBugFix: false,
                  requireApprovalWait: true,
                }
                const forgedExecId = yield* VerificationAttemptWorkflow.execute(
                  forgedPayload,
                  { discard: true },
                )
                const forgedToken = yield* DurableDeferred.token(
                  HumanApprovalDeferred,
                ).pipe(
                  Effect.provideService(
                    WorkflowEngine.WorkflowInstance,
                    WorkflowEngine.WorkflowInstance.initial(
                      VerificationAttemptWorkflow,
                      forgedExecId,
                    ),
                  ),
                )
                yield* DurableDeferred.succeed(HumanApprovalDeferred, {
                  token: forgedToken,
                  value: { authorizationReceiptId: forgedReceipt },
                })
                const forgedErr = yield* VerificationAttemptWorkflow.execute(
                  forgedPayload,
                ).pipe(Effect.flip)

                const validPayload = {
                  ...forgedPayload,
                  attemptId: AttemptId.make('att_valid_sig'),
                }
                const validExecId = yield* VerificationAttemptWorkflow.execute(
                  validPayload,
                  { discard: true },
                )
                const validToken = yield* DurableDeferred.token(
                  HumanApprovalDeferred,
                ).pipe(
                  Effect.provideService(
                    WorkflowEngine.WorkflowInstance,
                    WorkflowEngine.WorkflowInstance.initial(
                      VerificationAttemptWorkflow,
                      validExecId,
                    ),
                  ),
                )
                yield* DurableDeferred.succeed(HumanApprovalDeferred, {
                  token: validToken,
                  value: { authorizationReceiptId: validReceipt },
                })
                const validResult =
                  yield* VerificationAttemptWorkflow.execute(validPayload)

                return { forgedErr, validResult }
              }).pipe(Effect.provide(harness.services)),
            )

            yield* then(
              'forged receipt fails with fixed domain tag authorization_denied and valid receipt completes cleanly',
              Effect.sync(() => {
                expect(outcome.forgedErr._tag).toBe('WorkflowControlError')
                expect(outcome.forgedErr.tag).toBe('authorization_denied')
                expect(outcome.validResult.outcome).toBe('passed')
              }),
            )
          }),
        ),
    )

    it.effect(
      'Given a hardened PersistedQueue whose handler fails with typed errors and defects across maxAttempts, When takeWithDeadLetterLedger exhausts retries and escalateDeadLettersToInbox runs, Then only fixed domain tags are persisted to the Postgres ledger and queue storage and dead letters escalate idempotently',
      () =>
        runEffectScenario(({ given, when, then }) =>
          Effect.gen(function* () {
            const setup = yield* given(
              'an in-memory PersistedQueue store and WorkflowQueueLedgerPort',
              Effect.gen(function* () {
                const ledgerHandle = yield* makeInMemoryWorkflowQueueLedger
                const escalatedIdsRef = yield* Ref.make<
                  ReadonlyArray<QueueEntryId>
                >([])
                const services = yield* Layer.build(
                  Layer.mergeAll(
                    PersistedQueue.layer.pipe(
                      Layer.provide(PersistedQueue.layerStoreMemory),
                    ),
                    Layer.succeed(WorkflowQueueLedgerPort, ledgerHandle.store),
                  ),
                )
                return { ledgerHandle, escalatedIdsRef, services }
              }),
            )

            const outcome = yield* when(
              'a reference item fails on attempt 1 (typed error) and dies on attempt 2 (defect), and dead-letter escalation runs twice',
              Effect.gen(function* () {
                const hardened = yield* makeHardenedVerificationQueue({
                  retrySchedule: Schedule.spaced('1 millis'),
                })
                const entryId = QueueEntryId.make('q_dlq_1')
                yield* hardened.offerReference({
                  entryId,
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: AttemptId.make('att_dlq_1'),
                })

                const fail1 = yield* hardened
                  .takeWithDeadLetterLedger(() =>
                    Effect.fail(
                      SimulatedQueueFailure.make({ reason: 'secret_boom_1' }),
                    ),
                  )
                  .pipe(Effect.flip)
                yield* TestClock.adjust('5 millis')
                const fail2 = yield* hardened
                  .takeWithDeadLetterLedger(() => Effect.die('raw_stack_boom'))
                  .pipe(Effect.flip)

                const ledgerBeforeEscalate =
                  yield* setup.ledgerHandle.getQueueEntry(ORG_ID, entryId)

                const esc1 = yield* hardened.escalateDeadLettersToInbox({
                  organizationId: ORG_ID,
                  onEscalate: (entry) =>
                    Ref.update(setup.escalatedIdsRef, (arr) => [
                      ...arr,
                      entry.entryId,
                    ]).pipe(
                      Effect.mapError(() =>
                        StoragePersistenceError.make({
                          operation: 'escalate',
                          errorTag: 'never',
                        }),
                      ),
                    ),
                })
                const esc2 = yield* hardened.escalateDeadLettersToInbox({
                  organizationId: ORG_ID,
                  onEscalate: (entry) =>
                    Ref.update(setup.escalatedIdsRef, (arr) => [
                      ...arr,
                      entry.entryId,
                    ]).pipe(
                      Effect.mapError(() =>
                        StoragePersistenceError.make({
                          operation: 'escalate',
                          errorTag: 'never',
                        }),
                      ),
                    ),
                })

                return {
                  entryId,
                  fail1,
                  fail2,
                  ledgerBeforeEscalate,
                  esc1,
                  esc2,
                }
              }).pipe(Effect.provide(setup.services)),
            )

            yield* then(
              'queue receives scrubbed WorkflowControlError, Postgres ledger records unexpected_defect on final attempt, and Decision Inbox escalation is idempotent',
              Effect.sync(() => {
                expect(outcome.fail1._tag).toBe('WorkflowControlError')
                expect(outcome.fail2._tag).toBe('WorkflowControlError')
                expect(outcome.ledgerBeforeEscalate._tag).toBe('Some')
                if (outcome.ledgerBeforeEscalate._tag === 'Some') {
                  expect(outcome.ledgerBeforeEscalate.value.status).toBe(
                    'dead_lettered',
                  )
                  expect(outcome.ledgerBeforeEscalate.value.failureTag).toBe(
                    'unexpected_defect',
                  )
                  expect(outcome.ledgerBeforeEscalate.value.attempts).toBe(2)
                }
                expect(outcome.esc1.escalatedCount).toBe(1)
                expect(outcome.esc1.escalatedIds).toEqual([outcome.entryId])
                expect(outcome.esc2.escalatedCount).toBe(0)
              }),
            )
          }),
        ),
    )
  })
})
