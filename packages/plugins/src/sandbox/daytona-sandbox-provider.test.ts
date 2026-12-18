import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Ref from 'effect/Ref'
import { SandboxProviderPort } from '@patchplane/core/ports/SandboxProviderPort'
import {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  SandboxId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  DaytonaProviderConfig,
  type DaytonaRawCreateRequest,
  DaytonaRawTransport,
  DaytonaSandboxProviderLive,
} from './daytona-sandbox-provider.ts'

const ORG_ID = OrganizationId.make('org_daytona')
const CR_KEY = ChangeRequestKey.make('org_daytona:55:R_dt:9')
const ATTEMPT_ID = AttemptId.make('att_dt_1')

describe('DaytonaSandboxProviderLive Security Conformance (ADR 0011 §6 / S-08)', () => {
  it.effect(
    'Given DaytonaSandboxProviderLive, When creating execution/authoring sandboxes, polling destroying state, and listing leaks, Then public=false, autoDeleteInterval=0, block_all egress, destroying non-confirmation, and snapshots=undefined listing are strictly enforced',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'a DaytonaSandboxProviderLive backed by a recording raw transport where sbx_1 stays destroying and sbx_2 transitions to destroyed',
            Effect.gen(function* () {
              const createRequestsRef = yield* Ref.make<
                ReadonlyArray<DaytonaRawCreateRequest>
              >([])
              const listCallsRef = yield* Ref.make<
                ReadonlyArray<{
                  readonly labels: Readonly<Record<string, string>>
                  readonly snapshots: undefined
                }>
              >([])
              const seqRef = yield* Ref.make(0)

              const transportLayer = Layer.succeed(DaytonaRawTransport, {
                createSandbox: (req) =>
                  Ref.modify(seqRef, (n) => [n + 1, n + 1] as const).pipe(
                    Effect.flatMap((seq) =>
                      Ref.update(createRequestsRef, (arr) => [
                        ...arr,
                        req,
                      ]).pipe(
                        Effect.as({
                          id: `sbx_dt_${seq}`,
                          state: 'started',
                          labels: req.labels,
                        }),
                      ),
                    ),
                  ),
                getSandboxRawState: (sandboxId) =>
                  Effect.succeed(
                    Match.value(sandboxId === SandboxId.make('sbx_dt_1')).pipe(
                      Match.when(true, () => 'destroying'),
                      Match.when(false, () => 'destroyed'),
                      Match.exhaustive,
                    ),
                  ),
                execCommand: () =>
                  Effect.succeed({
                    exitCode: 0,
                    stdout: 'ok',
                    stderr: '',
                    durationMs: 12,
                  }),
                uploadFiles: () => Effect.void,
                deleteSandbox: () => Effect.void,
                listSandboxesAllSnapshots: (input) =>
                  Ref.update(listCallsRef, (arr) => [...arr, input]).pipe(
                    Effect.as([
                      {
                        id: 'sbx_dt_1',
                        state: 'destroying',
                        labels: {
                          'patchplane.owner': 'patchplane-v2',
                          'patchplane.org_id': ORG_ID,
                        },
                      },
                    ]),
                  ),
              })

              const configLayer = Layer.succeed(DaytonaProviderConfig, {
                egressContext: {
                  meteringGatewayHost: 'metering.patchplane.example',
                  pinnedPackageMirrorHosts: ['registry.npmjs.org'],
                  controlPlaneHosts: ['control.patchplane.example'],
                },
                deletionReadbackPolls: 2,
                deletionPollIntervalMs: 0,
              })

              const services = yield* Layer.build(
                DaytonaSandboxProviderLive.pipe(
                  Layer.provide(transportLayer),
                  Layer.provide(configLayer),
                ),
              )

              return { createRequestsRef, listCallsRef, services }
            }),
          )

          const outcome = yield* when(
            'execution and authoring sandboxes are created, deletion is attempted on destroying vs destroyed, and snapshot-independent list runs',
            Effect.gen(function* () {
              const provider = yield* SandboxProviderPort

              const execSbx = yield* provider.createIsolatedSandbox({
                organizationId: ORG_ID,
                changeRequestKey: CR_KEY,
                attemptId: ATTEMPT_ID,
                role: 'execution',
                ttlSeconds: 600,
                egressPolicy: {
                  role: 'execution',
                  mode: 'block_all',
                  allowedHosts: [],
                },
                env: {},
                labels: {
                  'patchplane.owner': 'patchplane-v2',
                  'patchplane.org_id': ORG_ID,
                  'patchplane.cr_key': CR_KEY,
                  'patchplane.attempt_id': ATTEMPT_ID,
                  'patchplane.role': 'execution',
                },
              })

              const authSbx = yield* provider.createIsolatedSandbox({
                organizationId: ORG_ID,
                changeRequestKey: CR_KEY,
                attemptId: ATTEMPT_ID,
                role: 'authoring',
                ttlSeconds: 600,
                egressPolicy: {
                  role: 'authoring',
                  mode: 'allowlist',
                  allowedHosts: ['metering.patchplane.example'],
                },
                env: {},
                labels: {
                  'patchplane.owner': 'patchplane-v2',
                  'patchplane.org_id': ORG_ID,
                  'patchplane.cr_key': CR_KEY,
                  'patchplane.attempt_id': ATTEMPT_ID,
                  'patchplane.role': 'authoring',
                },
              })

              const destroyingErr = yield* provider
                .deleteAndConfirmRawState(execSbx.sandboxId)
                .pipe(Effect.flip)

              const confirmedDelete = yield* provider.deleteAndConfirmRawState(
                authSbx.sandboxId,
              )

              const roleMismatchErr = yield* provider
                .createIsolatedSandbox({
                  organizationId: ORG_ID,
                  changeRequestKey: CR_KEY,
                  attemptId: ATTEMPT_ID,
                  role: 'execution',
                  ttlSeconds: 600,
                  egressPolicy: {
                    role: 'authoring',
                    mode: 'allowlist',
                    allowedHosts: ['metering.patchplane.example'],
                  },
                  env: {},
                  labels: {
                    'patchplane.owner': 'patchplane-v2',
                    'patchplane.org_id': ORG_ID,
                    'patchplane.cr_key': CR_KEY,
                    'patchplane.attempt_id': ATTEMPT_ID,
                    'patchplane.role': 'execution',
                  },
                })
                .pipe(Effect.flip)

              const listed =
                yield* provider.listByOwnerLabelsWithoutSnapshotFilter({
                  organizationId: ORG_ID,
                })

              const createRequests = yield* Ref.get(setup.createRequestsRef)
              const listCalls = yield* Ref.get(setup.listCallsRef)
              return {
                execSbx,
                authSbx,
                destroyingErr,
                confirmedDelete,
                roleMismatchErr,
                listed,
                createRequests,
                listCalls,
              }
            }).pipe(Effect.provide(setup.services)),
          )

          yield* then(
            'all Daytona fail-open defaults are overridden, destroying fails deletion confirmation, destroyed succeeds, and list omits snapshot filters',
            Effect.sync(() => {
              expect(outcome.createRequests[0]?.public).toBe(false)
              expect(outcome.createRequests[0]?.autoDeleteInterval).toBe(0)
              expect(outcome.createRequests[0]?.networkBlockAll).toBe(true)
              expect(outcome.createRequests[1]?.networkBlockAll).toBe(false)
              expect(outcome.createRequests[1]?.networkAllowList).toBe(
                'metering.patchplane.example',
              )
              expect(outcome.destroyingErr._tag).toBe('SandboxSecurityError')
              expect(outcome.destroyingErr.reason).toBe('deletion_unconfirmed')
              expect(outcome.destroyingErr.detail).toBe('destroying')
              expect(outcome.confirmedDelete.confirmedState).toBe('destroyed')
              expect(outcome.roleMismatchErr._tag).toBe('SandboxSecurityError')
              expect(outcome.roleMismatchErr.reason).toBe(
                'egress_host_forbidden',
              )
              expect(outcome.listCalls[0]?.snapshots).toBeUndefined()
              expect(outcome.listed[0]?.rawState).toBe('destroying')
            }),
          )
        }),
      ),
  )
})
