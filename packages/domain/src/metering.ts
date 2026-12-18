import * as Arr from 'effect/Array'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { Stage2SecurityError } from './errors.ts'
import {
  AttemptId,
  ChangeRequestKey,
  CommitSha,
  OrganizationId,
  RedemptionNonceId,
  Sha256Hex,
  Stage2DispatchId,
  VirtualKeyId,
} from './ids.ts'

export const MeteringModelCallOutcome = Schema.Literals([
  'completed',
  'cancelled_confirmed',
  'cancelled_unconfirmed',
  'failed',
])
export type MeteringModelCallOutcome = typeof MeteringModelCallOutcome.Type

export const MeteringVirtualKeyRecord = Schema.Struct({
  virtualKeyId: VirtualKeyId,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  issuedAtMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  expiresAtMs: Schema.Int.check(Schema.isGreaterThan(0)),
  revokedAtMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
})
export type MeteringVirtualKeyRecord = typeof MeteringVirtualKeyRecord.Type

export const MeteringGatewayPolicy = Schema.Struct({
  gatewayHost: Schema.NonEmptyString,
  virtualKeyMaxTtlMs: Schema.Int.check(Schema.isGreaterThan(0)),
  mcpStopMaxRequestsPerWindow: Schema.Int.check(Schema.isGreaterThan(0)),
  mcpStopWindowMs: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type MeteringGatewayPolicy = typeof MeteringGatewayPolicy.Type

export const DEFAULT_METERING_GATEWAY_POLICY: MeteringGatewayPolicy = {
  gatewayHost: 'metering.patchplane.example',
  virtualKeyMaxTtlMs: 35 * 60 * 1_000,
  mcpStopMaxRequestsPerWindow: 3,
  mcpStopWindowMs: 5 * 60 * 1_000,
}

export const Stage2RedemptionPurpose = Schema.Literals([
  'download_apk',
  'download_driver',
  'upload_diagnostics',
])
export type Stage2RedemptionPurpose = typeof Stage2RedemptionPurpose.Type

export const Stage2RedemptionNonceRecord = Schema.Struct({
  nonceId: RedemptionNonceId,
  organizationId: OrganizationId,
  dispatchId: Stage2DispatchId,
  attemptId: AttemptId,
  purpose: Stage2RedemptionPurpose,
  expectedSha256: Schema.optional(Sha256Hex),
  maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  issuedAtMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  expiresAtMs: Schema.Int.check(Schema.isGreaterThan(0)),
  consumedAtMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
})
export type Stage2RedemptionNonceRecord =
  typeof Stage2RedemptionNonceRecord.Type

export const Stage2DispatchRecord = Schema.Struct({
  dispatchId: Stage2DispatchId,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  targetRepoVisibility: Schema.Literals(['private', 'public']),
  runnerRepoIsDedicatedPrivate: Schema.Boolean,
  workflowId: Schema.NonEmptyString,
  dispatchedDefaultBranchSha: CommitSha,
  attemptNonce: Schema.NonEmptyString,
  apkSha256: Sha256Hex,
  driverSha256: Sha256Hex,
  workflowRunId: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  dispatchedAtMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  callbackFinalizedAtMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
})
export type Stage2DispatchRecord = typeof Stage2DispatchRecord.Type

export const Stage2CallbackPayload = Schema.Struct({
  dispatchId: Stage2DispatchId,
  workflowRunId: Schema.Int.check(Schema.isGreaterThan(0)),
  workflowId: Schema.NonEmptyString,
  headSha: CommitSha,
  attemptNonce: Schema.NonEmptyString,
  observedApkSha256: Sha256Hex,
  observedDriverSha256: Sha256Hex,
  passed: Schema.Boolean,
  summaryCode: Schema.NonEmptyString,
})
export type Stage2CallbackPayload = typeof Stage2CallbackPayload.Type

export const Stage2WorkflowDefinitionCheck = Schema.Struct({
  dispatchesDefaultBranchOnly: Schema.Boolean,
  checksOutPrHead: Schema.Boolean,
  permissionsEmpty: Schema.Boolean,
  usesActionsCache: Schema.Boolean,
  targetRepoVisibility: Schema.Literals(['private', 'public']),
  runnerRepoIsDedicatedPrivate: Schema.Boolean,
})
export type Stage2WorkflowDefinitionCheck =
  typeof Stage2WorkflowDefinitionCheck.Type

/**
 * Pure static validation of a Stage-2 GitHub Actions KVM dispatch contract
 * (ADR 0012 §5 / S-12 / N-3):
 * - Default-branch workflow dispatch only; zero PR-head checkout.
 * - `permissions: {}` (no `id-token`, no repo/cloud secrets).
 * - Zero `actions/cache` reads or writes.
 * - Public target repositories require a dedicated private runner repo.
 */
export const validateStage2DispatchContract = (
  check: Stage2WorkflowDefinitionCheck,
): Option.Option<Stage2SecurityError> =>
  Match.value({
    nonDefault: !check.dispatchesDefaultBranchOnly,
    prHeadCheckout: check.checksOutPrHead,
    nonEmptyPerms: !check.permissionsEmpty,
    cacheEnabled: check.usesActionsCache,
    publicWithoutDedicatedRunner:
      check.targetRepoVisibility === 'public' &&
      !check.runnerRepoIsDedicatedPrivate,
  }).pipe(
    Match.when({ nonDefault: true }, () =>
      Option.some(
        Stage2SecurityError.make({
          reason: 'non_default_branch_dispatch_forbidden',
        }),
      ),
    ),
    Match.when({ prHeadCheckout: true }, () =>
      Option.some(
        Stage2SecurityError.make({ reason: 'pr_head_checkout_forbidden' }),
      ),
    ),
    Match.when({ nonEmptyPerms: true }, () =>
      Option.some(
        Stage2SecurityError.make({
          reason: 'non_empty_workflow_permissions',
        }),
      ),
    ),
    Match.when({ cacheEnabled: true }, () =>
      Option.some(
        Stage2SecurityError.make({ reason: 'actions_cache_forbidden' }),
      ),
    ),
    Match.when({ publicWithoutDedicatedRunner: true }, () =>
      Option.some(
        Stage2SecurityError.make({
          reason: 'public_repo_requires_dedicated_runner',
        }),
      ),
    ),
    Match.orElse(() => Option.none<Stage2SecurityError>()),
  )

/**
 * Strict allowlist of pure UI-only Maestro top-level/step commands
 * (ADR 0012 §5.3). Host-executing primitives (`runScript`, `evalScript`,
 * `http`, `runFlow`, GraalJS `${...}` interpolation, quoted/escaped YAML keys)
 * are rejected fail-closed.
 */
const ALLOWED_MAESTRO_COMMANDS: ReadonlySet<string> = new Set([
  'appId',
  'name',
  'tags',
  'launchApp',
  'stopApp',
  'clearState',
  'clearKeychain',
  'tapOn',
  'doubleTapOn',
  'longPressOn',
  'inputText',
  'eraseText',
  'hideKeyboard',
  'scroll',
  'scrollUntilVisible',
  'swipe',
  'back',
  'pressKey',
  'assertVisible',
  'assertNotVisible',
  'extendedWaitUntil',
  'waitForAnimationToEnd',
  'takeScreenshot',
  'setLocation',
])

const ALLOWED_MAESTRO_SUBKEYS: ReadonlySet<string> = new Set([
  'id',
  'text',
  'index',
  'point',
  'enabled',
  'checked',
  'focused',
  'selected',
  'optional',
  'timeout',
  'direction',
  'speed',
  'start',
  'end',
  'duration',
  'visible',
  'notVisible',
  'element',
  'label',
  'latitude',
  'longitude',
  'clearState',
  'clearKeychain',
  'stopApp',
  'permissions',
])

const GRAAL_INTERPOLATION_PATTERN = /\$\{[^}]*\}/
const QUOTED_OR_EXPLICIT_KEY_PATTERN =
  /^\s*(?:-\s*)?(?:["'][^"']+["']\s*:|\?\s+)/
const YAML_COMMAND_KEY_PATTERN =
  /^\s*(?:-\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::|$)/
const INLINE_FLOW_BRACE_PATTERN = /[{}]/
const FORBIDDEN_HOST_EXEC_TOKENS: ReadonlyArray<RegExp> = [
  /\brunScript\b/i,
  /\bevalScript\b/i,
  /\brunFlow\b/i,
  /\bhttp\s*(?:\.|\[|:)/i,
  /\bfetch\s*\(/i,
  /\beval\s*\(/i,
]

/**
 * Statically validates a Stage-2 Maestro / mobile test driver using a strict
 * UI-command allowlist and banning GraalJS `${...}`, quoted/escaped YAML keys,
 * inline flow maps, and host-executing primitives (`runScript`, `evalScript`,
 * `runFlow`, `http`) (ADR 0012 §5.3).
 */
export const validateSafeStage2TestDriver = (
  driverSource: string,
): Option.Option<Stage2SecurityError> => {
  const normalized = Str.replace(/\r\n/g, '\n')(driverSource)
  const upfrontDetail = Match.value({
    empty: Str.trim(normalized) === '',
    graalJs: GRAAL_INTERPOLATION_PATTERN.test(normalized),
    hostExec: Arr.some(FORBIDDEN_HOST_EXEC_TOKENS, (pattern) =>
      pattern.test(normalized),
    ),
  }).pipe(
    Match.when({ empty: true }, () => 'empty_driver' as const),
    Match.when({ graalJs: true }, () => 'graal_js_interpolation' as const),
    Match.when({ hostExec: true }, () => 'host_exec_primitive' as const),
    Match.orElse(() => undefined),
  )
  if (upfrontDetail !== undefined) {
    return Option.some(
      Stage2SecurityError.make({
        reason: 'forbidden_driver_primitive',
        detail: upfrontDetail,
      }),
    )
  }

  const lines = Str.split('\n')(normalized)
  for (const rawLine of lines) {
    const trimmed = Str.trim(rawLine)
    if (trimmed === '' || trimmed === '---' || Str.startsWith('#')(trimmed)) {
      continue
    }
    const isIndentedSubkey =
      Str.startsWith('  ')(rawLine) && !Str.startsWith('-')(trimmed)
    const match = YAML_COMMAND_KEY_PATTERN.exec(rawLine)
    const key = match?.[1] ?? ''
    const allowed = Match.value(isIndentedSubkey).pipe(
      Match.when(true, () => ALLOWED_MAESTRO_SUBKEYS.has(key)),
      Match.when(false, () => ALLOWED_MAESTRO_COMMANDS.has(key)),
      Match.exhaustive,
    )
    const lineViolation = Match.value({
      quotedOrFlow:
        QUOTED_OR_EXPLICIT_KEY_PATTERN.test(rawLine) ||
        INLINE_FLOW_BRACE_PATTERN.test(rawLine),
      unmatched: match === null,
      disallowedKey: !allowed,
    }).pipe(
      Match.when({ quotedOrFlow: true }, () => 'quoted_or_flow_yaml_key'),
      Match.when({ unmatched: true }, () => 'unrecognized_yaml_line'),
      Match.when({ disallowedKey: true }, () =>
        Match.value(key.length > 0).pipe(
          Match.when(true, () => key),
          Match.when(false, () => 'disallowed_key'),
          Match.exhaustive,
        ),
      ),
      Match.orElse(() => undefined),
    )
    if (lineViolation !== undefined) {
      return Option.some(
        Stage2SecurityError.make({
          reason: 'forbidden_driver_primitive',
          detail: lineViolation,
        }),
      )
    }
  }
  return Option.none()
}
