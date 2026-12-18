import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Ref from 'effect/Ref'
import { SandboxSecurityError } from '@patchplane/domain/errors'
import {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  SandboxId,
} from '@patchplane/domain/ids'
import type { SandboxRawState, SandboxRecord } from '@patchplane/domain/sandbox'
import { runEffectScenario } from '@patchplane/testing'
import {
  type SandboxListedItem,
  SandboxProviderPort,
  type SandboxProviderPortShape,
} from '../ports/SandboxProviderPort.ts'
import { WorkflowQueueLedgerPort } from '../ports/WorkflowQueueLedgerPort.ts'
import { makeInMemoryWorkflowQueueLedger } from '../testing/InMemoryExecutionStores.ts'
import {
  SandboxSecurityPolicyConfig,
  SandboxSecurityService,
  SandboxSecurityServiceLive,
} from './SandboxSecurityService.ts'

const ORG_ID = OrganizationId.make('org_sandbox_sec')
const CR_KEY = ChangeRequestKey.make('org_sandbox_sec:42:R_repo1:7')
const ATTEMPT_1 = AttemptId.make('att_1')
const ATTEMPT_2 = AttemptId.make('att_2')

const POLICY_CONFIG_LAYER = Layer.succeed(SandboxSecurityPolicyConfig, {
  egressContext: {
    meteringGatewayHost: 'metering.patchplane.example',
    pinnedPackageMirrorHosts: ['registry.npmjs.org'],
    controlPlaneHosts: ['control.patchplane.example'],
  },
  defaultTtlSeconds: 900,
})

const makeMockSandboxProvider = (options: {
  readonly rawStateBySandbox?: Readonly<Record<string, SandboxRawState>>
  readonly listedItems?: ReadonlyArray<SandboxListedItem>
}): Effect.Effect<{
  readonly port: SandboxProviderPortShape
  readonly deletedIdsRef: Ref.Ref<ReadonlyArray<SandboxId>>
}> =>
  Effect.gen(function* () {
    const seqRef = yield* Ref.make(0)
    const deletedIdsRef = yield* Ref.make<ReadonlyArray<SandboxId>>([])
    const stateMap = options.rawStateBySandbox ?? {}
    const listedItems = options.listedItems ?? []

    const port: SandboxProviderPortShape = {
      providerName: 'mock-daytona',
      createIsolatedSandbox: (input) =>
        Ref.modify(seqRef, (n) => [n + 1, n + 1] as const).pipe(
          Effect.map((seq): SandboxRecord => ({
            sandboxId: SandboxId.make(`sbx_${seq}`),
            provider: 'mock-daytona',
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
          })),
        ),
      exec: () =>
        Effect.succeed({ exitCode: 0, stdout: '', stderr: '', durationMs: 10 }),
      writeFiles: () => Effect.void,
      readRawState: (sandboxId) =>
        Effect.succeed(stateMap[sandboxId] ?? 'destroyed'),
      deleteAndConfirmRawState: (sandboxId) =>
        Effect.gen(function* () {
          yield* Ref.update(deletedIdsRef, (arr) => [...arr, sandboxId])
          const state = stateMap[sandboxId] ?? 'destroyed'
          if (state === 'destroyed' || state === 'not_found') {
            return { confirmedState: state }
          }
          return yield* SandboxSecurityError.make({
            reason: 'deletion_unconfirmed',
            sandboxId,
            detail: state,
          })
        }),
      listByOwnerLabelsWithoutSnapshotFilter: () => Effect.succeed(listedItems),
    }

    return { port, deletedIdsRef }
  })

describe('SandboxSecurityService Scenarios (ADR 0011 §6 / S-07, S-08)', () => {
  it.effect(
    'Given a sandbox stuck in destroying state, When destroyOrQuarantine runs and a caller attempts to reuse that sandboxId, Then the sandbox is quarantined and reuse is forbidden',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'a provider where sbx_stuck remains in raw state destroying',
            Effect.gen(function* () {
              const stuckId = SandboxId.make('sbx_stuck')
              const ledgerHandle = yield* makeInMemoryWorkflowQueueLedger
              const providerHandle = yield* makeMockSandboxProvider({
                rawStateBySandbox: { [stuckId]: 'destroying' },
              })
              const services = yield* Layer.build(
                SandboxSecurityServiceLive.pipe(
                  Layer.provide(
                    Layer.succeed(SandboxProviderPort, providerHandle.port),
                  ),
                  Layer.provide(
                    Layer.succeed(WorkflowQueueLedgerPort, ledgerHandle.store),
                  ),
                  Layer.provide(POLICY_CONFIG_LAYER),
                ),
              )
              return { stuckId, services, ledgerHandle }
            }),
          )

          const outcomes = yield* when(
            'destroyOrQuarantine runs on sbx_stuck followed by a reuse attempt',
            Effect.gen(function* () {
              const service = yield* SandboxSecurityService
              const destroyResult = yield* service.destroyOrQuarantine({
                organizationId: ORG_ID,
                changeRequestKey: CR_KEY,
                attemptId: ATTEMPT_1,
                sandboxId: setup.stuckId,
              })
              const reuseFailure = yield* service
                .provisionIsolatedSandbox({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_2,
                  role: 'execution',
                  egressPolicy: {
                    role: 'execution',
                    mode: 'block_all',
                    allowedHosts: [],
                  },
                  priorSandboxId: setup.stuckId,
                })
                .pipe(Effect.flip)
              const quarantined =
                yield* setup.ledgerHandle.store.listQuarantinedSandboxes({
                  organizationId: ORG_ID,
                })
              return { destroyResult, reuseFailure, quarantined }
            }).pipe(Effect.provide(setup.services)),
          )

          yield* then(
            'destroyOrQuarantine records quarantine on raw state destroying and reuse fails closed',
            Effect.sync(() => {
              expect(outcomes.destroyResult.status).toBe('quarantined')
              expect(
                outcomes.destroyResult.quarantineRecord?.lastObservedState,
              ).toBe('destroying')
              expect(outcomes.quarantined.length).toBe(1)
              expect(outcomes.reuseFailure._tag).toBe('SandboxSecurityError')
              if (outcomes.reuseFailure._tag === 'SandboxSecurityError') {
                expect(outcomes.reuseFailure.reason).toBe(
                  'quarantined_resource_reuse_forbidden',
                )
              }
            }),
          )
        }),
      ),
  )

  it.effect(
    'Given active, leaked, stuck, and foreign-owner sandboxes across snapshots, When reconcileLeakedSandboxes runs, Then only inactive org-owned sandboxes are destroyed or quarantined while foreign and active ones are untouched',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'four sandboxes: active owned, leaked owned, stuck owned, and foreign tenant',
            Effect.gen(function* () {
              const activeId = SandboxId.make('sbx_active')
              const leakedId = SandboxId.make('sbx_leaked')
              const stuckLeakId = SandboxId.make('sbx_stuck_leak')
              const foreignId = SandboxId.make('sbx_foreign')

              const ledgerHandle = yield* makeInMemoryWorkflowQueueLedger
              const providerHandle = yield* makeMockSandboxProvider({
                rawStateBySandbox: {
                  [leakedId]: 'destroyed',
                  [stuckLeakId]: 'destroying',
                },
                listedItems: [
                  {
                    sandboxId: activeId,
                    provider: 'mock-daytona',
                    rawState: 'started',
                    labels: {
                      'patchplane.owner': 'patchplane-v2',
                      'patchplane.org_id': ORG_ID,
                      'patchplane.cr_key': CR_KEY,
                      'patchplane.attempt_id': ATTEMPT_1,
                    },
                  },
                  {
                    sandboxId: leakedId,
                    provider: 'mock-daytona',
                    rawState: 'started',
                    labels: {
                      'patchplane.owner': 'patchplane-v2',
                      'patchplane.org_id': ORG_ID,
                      'patchplane.cr_key': CR_KEY,
                      'patchplane.attempt_id': ATTEMPT_2,
                    },
                  },
                  {
                    sandboxId: stuckLeakId,
                    provider: 'mock-daytona',
                    rawState: 'started',
                    labels: {
                      'patchplane.owner': 'patchplane-v2',
                      'patchplane.org_id': ORG_ID,
                      'patchplane.cr_key': CR_KEY,
                      'patchplane.attempt_id': AttemptId.make('att_old'),
                    },
                  },
                  {
                    sandboxId: foreignId,
                    provider: 'mock-daytona',
                    rawState: 'started',
                    labels: {
                      'patchplane.owner': 'patchplane-v2',
                      'patchplane.org_id': 'org_other_tenant',
                      'patchplane.cr_key': 'org_other_tenant:42:R_repo1:7',
                      'patchplane.attempt_id': 'att_other',
                    },
                  },
                  {
                    sandboxId: SandboxId.make('sbx_cross_org_cr'),
                    provider: 'mock-daytona',
                    rawState: 'started',
                    labels: {
                      'patchplane.owner': 'patchplane-v2',
                      'patchplane.org_id': ORG_ID,
                      'patchplane.cr_key': 'org_other_tenant:42:R_repo1:7',
                      'patchplane.attempt_id': 'att_tampered',
                    },
                  },
                ],
              })
              const services = yield* Layer.build(
                SandboxSecurityServiceLive.pipe(
                  Layer.provide(
                    Layer.succeed(SandboxProviderPort, providerHandle.port),
                  ),
                  Layer.provide(
                    Layer.succeed(WorkflowQueueLedgerPort, ledgerHandle.store),
                  ),
                  Layer.provide(POLICY_CONFIG_LAYER),
                ),
              )
              return {
                activeId,
                leakedId,
                stuckLeakId,
                foreignId,
                providerHandle,
                services,
              }
            }),
          )

          const result = yield* when(
            'reconcileLeakedSandboxes executes with ATTEMPT_1 marked active',
            Effect.gen(function* () {
              const service = yield* SandboxSecurityService
              const report = yield* service.reconcileLeakedSandboxes({
                organizationId: ORG_ID,
                activeAttemptIds: new Set([ATTEMPT_1]),
              })
              const deletedCalls = yield* Ref.get(
                setup.providerHandle.deletedIdsRef,
              )
              return { report, deletedCalls }
            }).pipe(Effect.provide(setup.services)),
          )

          yield* then(
            'foreign and active sandboxes are skipped, leaked sandbox is confirmed destroyed, and stuck leak is quarantined',
            Effect.sync(() => {
              expect(result.report.scannedCount).toBe(5)
              expect(result.report.skippedNonOwnerCount).toBe(2)
              expect(result.report.destroyedIds).toEqual([setup.leakedId])
              expect(result.report.quarantinedIds).toEqual([setup.stuckLeakId])
              expect(result.deletedCalls).not.toContain(setup.activeId)
              expect(result.deletedCalls).not.toContain(setup.foreignId)
            }),
          )
        }),
      ),
  )
})
