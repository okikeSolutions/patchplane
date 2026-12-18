import * as Arr from 'effect/Array'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Rec from 'effect/Record'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { SandboxSecurityError } from './errors.ts'
import {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  SandboxId,
} from './ids.ts'

export const SandboxRole = Schema.Literals([
  'authoring',
  'install',
  'execution',
])
export type SandboxRole = typeof SandboxRole.Type

/**
 * Raw provider sandbox lifecycle state (ADR 0011 §6 / S-08).
 * Patchplane NEVER collapses `'destroying'` into deleted/undefined.
 */
export const SandboxRawState = Schema.Literals([
  'creating',
  'starting',
  'started',
  'stopping',
  'stopped',
  'destroying',
  'destroyed',
  'error',
  'build_failed',
  'not_found',
])
export type SandboxRawState = typeof SandboxRawState.Type

export const isConfirmedDeletedRawState = (state: SandboxRawState): boolean =>
  state === 'destroyed' || state === 'not_found'

export const SandboxEgressMode = Schema.Literals(['block_all', 'allowlist'])
export type SandboxEgressMode = typeof SandboxEgressMode.Type

export const HostScopedSecretPlaceholder = Schema.Struct({
  envVarName: Schema.NonEmptyString,
  allowedHost: Schema.NonEmptyString,
  placeholderRef: Schema.NonEmptyString,
})
export type HostScopedSecretPlaceholder =
  typeof HostScopedSecretPlaceholder.Type

export const SandboxEgressPolicy = Schema.Struct({
  role: SandboxRole,
  mode: SandboxEgressMode,
  allowedHosts: Schema.Array(Schema.NonEmptyString),
  /**
   * Authoring-sandbox-only exception for a pinned external model-provider API
   * host when a verifier CLI cannot route through Patchplane's metering gateway
   * (ADR 0012 §3.3 / S-07). Strictly forbidden in execution/install sandboxes.
   */
  externalProviderException: Schema.optional(
    Schema.Struct({
      providerHost: Schema.NonEmptyString,
      webAuthnAuthorized: Schema.Boolean,
      hostScopedSecret: Schema.optional(HostScopedSecretPlaceholder),
    }),
  ),
})
export type SandboxEgressPolicy = typeof SandboxEgressPolicy.Type

export const SandboxOwnerLabels = Schema.Struct({
  'patchplane.owner': Schema.Literal('patchplane-v2'),
  'patchplane.org_id': OrganizationId,
  'patchplane.cr_key': ChangeRequestKey,
  'patchplane.attempt_id': AttemptId,
  'patchplane.role': SandboxRole,
})
export type SandboxOwnerLabels = typeof SandboxOwnerLabels.Type

export const SandboxRecord = Schema.Struct({
  sandboxId: SandboxId,
  provider: Schema.NonEmptyString,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  role: SandboxRole,
  rawState: SandboxRawState,
  publicAccess: Schema.Literal(false),
  ttlSeconds: Schema.Int.check(Schema.isGreaterThan(0)),
  autoDeleteInterval: Schema.Literal(0),
  networkBlockAll: Schema.Boolean,
  labels: SandboxOwnerLabels,
  createdAtMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type SandboxRecord = typeof SandboxRecord.Type

export const SandboxQuarantineRecord = Schema.Struct({
  sandboxId: SandboxId,
  provider: Schema.NonEmptyString,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  lastObservedState: SandboxRawState,
  reason: Schema.NonEmptyString,
  quarantinedAtMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type SandboxQuarantineRecord = typeof SandboxQuarantineRecord.Type

export const SandboxExecResult = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type SandboxExecResult = typeof SandboxExecResult.Type

export const SANDBOX_MAX_TTL_SECONDS = 3_600
export const SANDBOX_CLEANUP_BUDGET_MS = 5 * 60 * 1_000
export const HOST_SCOPED_SECRET_REF_PREFIX = 'pp_secret_ref:'

/**
 * Strict RFC-1123 public FQDN grammar:
 * - At least two dot-separated labels (`example.com`).
 * - Each label 1..63 ASCII alnum/hyphen chars, cannot start/end with hyphen.
 * - Final TLD label must contain at least one ASCII letter (eliminating ALL
 *   raw IPv4, octal `0177.0.0.1`, hex `0x7f.0.0.1`, integer `2130706433`,
 *   shortened `127.1`, IPv6, port `:80`, comma `,`, and delimiter injections).
 */
const STRICT_PUBLIC_FQDN_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/

const FORBIDDEN_HOST_SUFFIXES: ReadonlyArray<string> = [
  '.internal',
  '.local',
  '.localhost',
  '.arpa',
  '.home.arpa',
  '.localdomain',
  '.intranet',
  '.corp',
]

const FORBIDDEN_EXACT_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  'instance-data',
])

export const normalizeEgressHost = (raw: string): string =>
  Str.toLowerCase(Str.trim(raw))

const safeErrorDetail = (value: string, fallback: string): string =>
  Match.value(value.length > 0).pipe(
    Match.when(true, () => value),
    Match.when(false, () => fallback),
    Match.exhaustive,
  )

/**
 * Returns `true` when `rawHost` is NOT a strict public RFC-1123 FQDN, or
 * targets loopback, RFC1918, raw IPv4/IPv6 (in any decimal/octal/hex/short/
 * expanded encoding), ports, comma/delimiter injections, wildcards, internal
 * DNS suffixes, or any Patchplane control-plane host.
 */
export const isForbiddenEgressHost = (input: {
  readonly rawHost: string
  readonly controlPlaneHosts: ReadonlyArray<string>
}): boolean => {
  const host = normalizeEgressHost(input.rawHost)
  if (
    host.length === 0 ||
    host.length > 253 ||
    !STRICT_PUBLIC_FQDN_PATTERN.test(host)
  ) {
    return true
  }
  const forbiddenControlPlane = Arr.some(
    input.controlPlaneHosts,
    (cp) => normalizeEgressHost(cp) === host,
  )
  return (
    FORBIDDEN_EXACT_HOSTS.has(host) ||
    forbiddenControlPlane ||
    Arr.some(FORBIDDEN_HOST_SUFFIXES, (suffix) => Str.endsWith(suffix)(host))
  )
}

export interface EgressValidationContext {
  readonly meteringGatewayHost: string
  readonly pinnedPackageMirrorHosts: ReadonlyArray<string>
  readonly controlPlaneHosts: ReadonlyArray<string>
}

/**
 * Pure fail-closed validation of a sandbox egress policy (ADR 0011 §6 / ADR 0012 §3.3 / S-07):
 * - Enforces strict public RFC-1123 FQDNs (blocks all raw IPs, ports, commas,
 *   RFC1918, loopback, link-local/metadata, wildcards, and control-plane hosts).
 * - Rejects fail-open empty allowlists (`mode: 'allowlist'` with `allowedHosts: []`).
 * - `execution` sandboxes MUST set `mode: 'block_all'` with zero allowed hosts and zero exceptions.
 * - `install` sandboxes allow ONLY pinned package mirrors (never model providers or arbitrary hosts).
 * - `authoring` sandboxes allow ONLY Patchplane's metering gateway, plus an optional
 *   authoring-only external model-provider host ONLY when WebAuthn-authorized AND paired
 *   with a matching `pp_secret_ref:` host-scoped secret placeholder.
 */
export const validateSandboxEgressPolicy = (input: {
  readonly policy: SandboxEgressPolicy
  readonly context: EgressValidationContext
}): Option.Option<SandboxSecurityError> => {
  const { policy, context } = input
  const normalizedAllowed = Arr.map(policy.allowedHosts, normalizeEgressHost)
  const normalizedMirrors = new Set(
    Arr.map(context.pinnedPackageMirrorHosts, normalizeEgressHost),
  )
  const normalizedGateway = normalizeEgressHost(context.meteringGatewayHost)

  const forbiddenHostFound = Arr.findFirst(normalizedAllowed, (host) =>
    isForbiddenEgressHost({
      rawHost: host,
      controlPlaneHosts: context.controlPlaneHosts,
    }),
  )
  if (Option.isSome(forbiddenHostFound)) {
    return Option.some(
      SandboxSecurityError.make({
        reason: 'egress_host_forbidden',
        detail: safeErrorDetail(forbiddenHostFound.value, 'empty_host'),
      }),
    )
  }

  return Match.value(policy.role).pipe(
    Match.when('execution', () => {
      const violated =
        policy.mode !== 'block_all' ||
        normalizedAllowed.length > 0 ||
        policy.externalProviderException !== undefined
      return Match.value(violated).pipe(
        Match.when(true, () =>
          Option.some(
            SandboxSecurityError.make({
              reason: 'execution_egress_must_block_all',
            }),
          ),
        ),
        Match.when(false, () => Option.none<SandboxSecurityError>()),
        Match.exhaustive,
      )
    }),
    Match.when('install', () =>
      Match.value({
        hasException: policy.externalProviderException !== undefined,
        emptyAllowlist:
          policy.mode === 'allowlist' && normalizedAllowed.length === 0,
        nonMirrorHost: Arr.findFirst(
          normalizedAllowed,
          (host) => !normalizedMirrors.has(host),
        ),
      }).pipe(
        Match.when({ hasException: true }, () =>
          Option.some(
            SandboxSecurityError.make({
              reason: 'egress_host_forbidden',
              detail: 'external_provider_forbidden_in_install',
            }),
          ),
        ),
        Match.when({ emptyAllowlist: true }, () =>
          Option.some(
            SandboxSecurityError.make({
              reason: 'egress_host_forbidden',
              detail: 'empty_allowlist',
            }),
          ),
        ),
        Match.when(
          ({ nonMirrorHost }) => Option.isSome(nonMirrorHost),
          ({ nonMirrorHost }) =>
            Option.some(
              SandboxSecurityError.make({
                reason: 'egress_host_forbidden',
                detail: Option.getOrElse(nonMirrorHost, () => 'unknown'),
              }),
            ),
        ),
        Match.orElse(() => Option.none<SandboxSecurityError>()),
      ),
    ),
    Match.when('authoring', () => {
      if (policy.mode === 'allowlist' && normalizedAllowed.length === 0) {
        return Option.some(
          SandboxSecurityError.make({
            reason: 'egress_host_forbidden',
            detail: 'empty_allowlist',
          }),
        )
      }
      const exc = policy.externalProviderException
      if (exc !== undefined) {
        const excHost = normalizeEgressHost(exc.providerHost)
        const excFailure = Match.value({
          missingWebAuthn: !exc.webAuthnAuthorized,
          forbiddenExcHost: isForbiddenEgressHost({
            rawHost: excHost,
            controlPlaneHosts: context.controlPlaneHosts,
          }),
          missingOrMismatchedSecret:
            exc.hostScopedSecret === undefined ||
            normalizeEgressHost(exc.hostScopedSecret.allowedHost) !== excHost ||
            !Str.startsWith(HOST_SCOPED_SECRET_REF_PREFIX)(
              exc.hostScopedSecret.placeholderRef,
            ) ||
            exc.hostScopedSecret.placeholderRef.length <=
              HOST_SCOPED_SECRET_REF_PREFIX.length,
        }).pipe(
          Match.when({ missingWebAuthn: true }, () =>
            Option.some(
              SandboxSecurityError.make({
                reason: 'authoring_external_provider_requires_webauthn',
              }),
            ),
          ),
          Match.when({ forbiddenExcHost: true }, () =>
            Option.some(
              SandboxSecurityError.make({
                reason: 'egress_host_forbidden',
                detail: safeErrorDetail(excHost, 'empty_host'),
              }),
            ),
          ),
          Match.when({ missingOrMismatchedSecret: true }, () =>
            Option.some(
              SandboxSecurityError.make({
                reason:
                  'authoring_external_provider_requires_host_scoped_secret',
              }),
            ),
          ),
          Match.orElse(() => Option.none<SandboxSecurityError>()),
        )
        if (Option.isSome(excFailure)) {
          return excFailure
        }
      }

      const permittedAuthoringHosts = new Set<string>([normalizedGateway])
      if (exc !== undefined) {
        permittedAuthoringHosts.add(normalizeEgressHost(exc.providerHost))
      }
      const unpermittedHost = Arr.findFirst(
        normalizedAllowed,
        (host) => !permittedAuthoringHosts.has(host),
      )
      return Option.map(unpermittedHost, (host) =>
        SandboxSecurityError.make({
          reason: 'egress_host_forbidden',
          detail: safeErrorDetail(host, 'empty_host'),
        }),
      )
    }),
    Match.exhaustive,
  )
}

const FORBIDDEN_CREDENTIAL_ENV_PATTERNS: ReadonlyArray<RegExp> = [
  /GITHUB_(?:TOKEN|APP_PRIVATE_KEY)/i,
  /GH_TOKEN/i,
  /WORKOS_API_KEY/i,
  /ANTHROPIC_API_KEY/i,
  /OPENAI_API_KEY/i,
  /GEMINI_API_KEY/i,
  /GOOGLE_API_KEY/i,
  /OPENROUTER_API_KEY/i,
  /CLAUDE_CODE_OAUTH_TOKEN/i,
  /CLOUDFLARE_API_TOKEN/i,
  /NEON_API_KEY/i,
  /DAYTONA_API_KEY/i,
  /AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)/i,
  /R2_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY)/i,
  /NPM_TOKEN/i,
  /DATABASE_URL/i,
  /OAUTH_REFRESH_TOKEN/i,
  /SUBSCRIPTION_TOKEN/i,
]

const FORBIDDEN_CREDENTIAL_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/,
  /\bsk_(?:live|test)_[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+)?PRIVATE\s+KEY-----/,
]

/**
 * Ensures zero forge tokens, control-plane secrets, or long-lived personal /
 * subscription credentials are passed into a hostile sandbox environment
 * (ADR 0012 §1.2, §3.3). Only exact policy-declared `pp_secret_ref:`
 * placeholder values are permitted for their bound environment variable name.
 */
export const detectForbiddenSandboxEnv = (input: {
  readonly env: Readonly<Record<string, string>>
  readonly allowedPlaceholders?: ReadonlyMap<string, string>
}): Option.Option<SandboxSecurityError> => {
  const allowedPlaceholders =
    input.allowedPlaceholders ?? new Map<string, string>()
  for (const [key, value] of Rec.toEntries(input.env)) {
    const expectedRef = allowedPlaceholders.get(key)
    const isExactAllowedPlaceholder =
      expectedRef !== undefined &&
      Str.startsWith(HOST_SCOPED_SECRET_REF_PREFIX)(expectedRef) &&
      value === expectedRef
    if (isExactAllowedPlaceholder) {
      continue
    }
    const forgedPlaceholderRef =
      expectedRef !== undefined ||
      Str.startsWith(HOST_SCOPED_SECRET_REF_PREFIX)(value)
    const forbiddenKey = Arr.some(FORBIDDEN_CREDENTIAL_ENV_PATTERNS, (pat) =>
      pat.test(key),
    )
    const forbiddenValue = Arr.some(
      FORBIDDEN_CREDENTIAL_VALUE_PATTERNS,
      (pat) => pat.test(value),
    )
    if (forgedPlaceholderRef || forbiddenKey || forbiddenValue) {
      return Option.some(
        SandboxSecurityError.make({
          reason: 'long_lived_credential_forbidden_in_sandbox',
          detail: safeErrorDetail(key, 'redacted_env_key'),
        }),
      )
    }
  }
  return Option.none()
}
