import { describe, expect, it } from '@effect/vitest'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import {
  validateDeviceVerificationDispatchContract,
  validateSafeDeviceTestDriver,
} from './metering.ts'
import {
  detectForbiddenSandboxEnv,
  type EgressValidationContext,
  isConfirmedDeletedRawState,
  isForbiddenEgressHost,
  SandboxRawState,
  validateSandboxEgressPolicy,
} from './sandbox.ts'

const EGRESS_CONTEXT: EgressValidationContext = {
  meteringGatewayHost: 'metering.patchplane.example',
  pinnedPackageMirrorHosts: ['registry.npmjs.org', 'pypi.org'],
  controlPlaneHosts: ['control.patchplane.example', 'inbox.patchplane.example'],
}

const AdversarialForbiddenHostSchema = Schema.Literals([
  '127.0.0.1',
  '127.0.0.1:8080',
  '127.1',
  '0177.0.0.1',
  '2130706433',
  '0x7f000001',
  'localhost',
  'localhost:3000',
  'localhost..',
  '10.0.0.5',
  '172.16.4.1',
  '192.168.1.10',
  '169.254.169.254',
  '169.254.169.254:80',
  'metadata.google.internal',
  '[::1]',
  '[::1]:8080',
  '0:0:0:0:0:0:0:1',
  '0:0:0:0:0:ffff:127.0.0.1',
  'fd00:ec2::254',
  'ff02::1',
  'control.patchplane.example',
  'control.patchplane.example:443',
  'inbox.patchplane.example',
  '*.npmjs.org',
  'service.internal',
  'api.openai.com,169.254.169.254',
  '   ',
])

const AdversarialMaestroSnippetSchema = Schema.Literals([
  '- runScript: steal.js',
  '- "runScript": steal.js',
  '- \'evalScript\': "x"',
  '- ? runScript\n  : steal.js',
  '- "http": { url: https://evil.example }',
  '- runFlow: evil.yaml',
  "- assertVisible: \"${http['get']('https://evil.example')}\"",
  '- assertVisible: "${output.secret}"',
])

describe('Phase 2B Sandbox Egress, Raw State & Device Verification Static Guard Properties', () => {
  it.prop(
    'isForbiddenEgressHost rejects RFC1918, loopback, ports, octal/hex/integer IPv4, expanded IPv6, comma injection, whitespace, and control-plane hosts without crashing',
    { host: AdversarialForbiddenHostSchema },
    ({ host }) => {
      expect(
        isForbiddenEgressHost({
          rawHost: host,
          controlPlaneHosts: EGRESS_CONTEXT.controlPlaneHosts,
        }),
      ).toBe(true)

      const authoringErr = validateSandboxEgressPolicy({
        policy: {
          role: 'authoring',
          mode: 'allowlist',
          allowedHosts: [host],
        },
        context: EGRESS_CONTEXT,
      })
      expect(Option.isSome(authoringErr)).toBe(true)
      expect(Option.getOrUndefined(authoringErr)?.reason).toBe(
        'egress_host_forbidden',
      )
    },
  )

  it.prop(
    'allowlist mode with zero hosts fails closed for both authoring and install roles',
    { role: Schema.Literals(['authoring', 'install']) },
    ({ role }) => {
      const emptyErr = validateSandboxEgressPolicy({
        policy: { role, mode: 'allowlist', allowedHosts: [] },
        context: EGRESS_CONTEXT,
      })
      expect(Option.getOrUndefined(emptyErr)?.reason).toBe(
        'egress_host_forbidden',
      )
      expect(Option.getOrUndefined(emptyErr)?.detail).toBe('empty_allowlist')
    },
  )

  it.prop(
    'execution sandboxes strictly require block_all with zero hosts and zero external provider exceptions',
    {
      host: Schema.Literals([
        'registry.npmjs.org',
        'metering.patchplane.example',
        'api.openai.com',
      ]),
    },
    ({ host }) => {
      const ok = validateSandboxEgressPolicy({
        policy: { role: 'execution', mode: 'block_all', allowedHosts: [] },
        context: EGRESS_CONTEXT,
      })
      expect(Option.isNone(ok)).toBe(true)

      const allowlistRejected = validateSandboxEgressPolicy({
        policy: { role: 'execution', mode: 'allowlist', allowedHosts: [host] },
        context: EGRESS_CONTEXT,
      })
      expect(Option.getOrUndefined(allowlistRejected)?.reason).toBe(
        'execution_egress_must_block_all',
      )

      const exceptionRejected = validateSandboxEgressPolicy({
        policy: {
          role: 'execution',
          mode: 'block_all',
          allowedHosts: [],
          externalProviderException: {
            providerHost: host,
            webAuthnAuthorized: true,
            hostScopedSecret: {
              envVarName: 'MODEL_SECRET',
              allowedHost: host,
              placeholderRef: 'pp_secret_ref:model',
            },
          },
        },
        context: EGRESS_CONTEXT,
      })
      expect(Option.getOrUndefined(exceptionRejected)?.reason).toBe(
        'execution_egress_must_block_all',
      )
    },
  )

  it.prop(
    'authoring external provider exception requires WebAuthn authorization AND a matching pp_secret_ref placeholder',
    {
      providerHost: Schema.Literals([
        'api.anthropic.com',
        'api.openai.com',
        'generativelanguage.googleapis.com',
      ]),
    },
    ({ providerHost }) => {
      const noWebAuthn = validateSandboxEgressPolicy({
        policy: {
          role: 'authoring',
          mode: 'allowlist',
          allowedHosts: ['metering.patchplane.example', providerHost],
          externalProviderException: {
            providerHost,
            webAuthnAuthorized: false,
            hostScopedSecret: {
              envVarName: 'LLM_PLACEHOLDER',
              allowedHost: providerHost,
              placeholderRef: 'pp_secret_ref:llm',
            },
          },
        },
        context: EGRESS_CONTEXT,
      })
      expect(Option.getOrUndefined(noWebAuthn)?.reason).toBe(
        'authoring_external_provider_requires_webauthn',
      )

      const badPrefixSecret = validateSandboxEgressPolicy({
        policy: {
          role: 'authoring',
          mode: 'allowlist',
          allowedHosts: ['metering.patchplane.example', providerHost],
          externalProviderException: {
            providerHost,
            webAuthnAuthorized: true,
            hostScopedSecret: {
              envVarName: 'LLM_PLACEHOLDER',
              allowedHost: providerHost,
              placeholderRef: 'raw_secret_value',
            },
          },
        },
        context: EGRESS_CONTEXT,
      })
      expect(Option.getOrUndefined(badPrefixSecret)?.reason).toBe(
        'authoring_external_provider_requires_host_scoped_secret',
      )

      const valid = validateSandboxEgressPolicy({
        policy: {
          role: 'authoring',
          mode: 'allowlist',
          allowedHosts: ['metering.patchplane.example', providerHost],
          externalProviderException: {
            providerHost,
            webAuthnAuthorized: true,
            hostScopedSecret: {
              envVarName: 'LLM_PLACEHOLDER',
              allowedHost: providerHost,
              placeholderRef: 'pp_secret_ref:llm',
            },
          },
        },
        context: EGRESS_CONTEXT,
      })
      expect(Option.isNone(valid)).toBe(true)
    },
  )

  it.prop(
    'isConfirmedDeletedRawState confirms ONLY destroyed and not_found (never destroying)',
    { rawState: SandboxRawState },
    ({ rawState }) => {
      const confirmed = isConfirmedDeletedRawState(rawState)
      if (rawState === 'destroyed' || rawState === 'not_found') {
        expect(confirmed).toBe(true)
      } else {
        expect(confirmed).toBe(false)
      }
    },
  )

  it.prop(
    'detectForbiddenSandboxEnv blocks forge/cloud/LLM credentials while permitting ONLY exact policy-declared host-scoped placeholders',
    {
      credPair: Schema.Literals([
        'GITHUB_TOKEN=github_pat_11ABCDEF0123456789_secret',
        'AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE',
        'ANTHROPIC_API_KEY=sk-ant-secretvalue1234567890',
        'CUSTOM_URL=https://user:pass@private.example/repo',
        'CLAUDE_CODE_OAUTH_TOKEN=tok_oauth_1234567890',
      ]),
    },
    ({ credPair }) => {
      const eqIdx = Option.getOrElse(Str.indexOf('=')(credPair), () => 0)
      const credKey = Str.slice(0, eqIdx)(credPair)
      const credVal = Str.slice(eqIdx + 1)(credPair)

      const blocked = detectForbiddenSandboxEnv({
        env: { [credKey]: credVal },
      })
      expect(Option.getOrUndefined(blocked)?.reason).toBe(
        'long_lived_credential_forbidden_in_sandbox',
      )

      const wrongRefBlocked = detectForbiddenSandboxEnv({
        env: { [credKey]: 'pp_secret_ref:different_ref' },
        allowedPlaceholders: new Map([[credKey, 'pp_secret_ref:bound_ref']]),
      })
      expect(Option.isSome(wrongRefBlocked)).toBe(true)

      const exactPlaceholderOk = detectForbiddenSandboxEnv({
        env: { [credKey]: 'pp_secret_ref:bound_ref' },
        allowedPlaceholders: new Map([[credKey, 'pp_secret_ref:bound_ref']]),
      })
      expect(Option.isNone(exactPlaceholderOk)).toBe(true)
    },
  )

  it.prop(
    'validateSafeDeviceTestDriver blocks YAML-quoted keys, explicit keys, GraalJS interpolation, runFlow, and host-executing primitives while allowing pure UI flows',
    { hostileSnippet: AdversarialMaestroSnippetSchema },
    ({ hostileSnippet }) => {
      const rejected = validateSafeDeviceTestDriver(
        `appId: com.arbeo.dev\n---\n- launchApp\n${hostileSnippet}\n`,
      )
      expect(Option.getOrUndefined(rejected)?.reason).toBe(
        'forbidden_driver_primitive',
      )

      const safe = validateSafeDeviceTestDriver(
        `appId: com.arbeo.dev\n---\n- launchApp\n- tapOn:\n  text: "Import"\n- assertVisible: "+05:00"\n`,
      )
      expect(Option.isNone(safe)).toBe(true)
    },
  )

  it.prop(
    'validateDeviceVerificationDispatchContract enforces default-branch-only, zero PR-head checkout, empty permissions, zero actions/cache, and private runner for public targets',
    {
      visibility: Schema.Literals(['private', 'public']),
    },
    ({ visibility }) => {
      const valid = validateDeviceVerificationDispatchContract({
        dispatchesDefaultBranchOnly: true,
        checksOutPrHead: false,
        permissionsEmpty: true,
        usesActionsCache: false,
        targetRepoVisibility: visibility,
        runnerRepoIsDedicatedPrivate: visibility === 'public',
      })
      expect(Option.isNone(valid)).toBe(true)

      const cacheRejected = validateDeviceVerificationDispatchContract({
        dispatchesDefaultBranchOnly: true,
        checksOutPrHead: false,
        permissionsEmpty: true,
        usesActionsCache: true,
        targetRepoVisibility: 'private',
        runnerRepoIsDedicatedPrivate: false,
      })
      expect(Option.getOrUndefined(cacheRejected)?.reason).toBe(
        'actions_cache_forbidden',
      )

      const publicWithoutDedicated = validateDeviceVerificationDispatchContract(
        {
          dispatchesDefaultBranchOnly: true,
          checksOutPrHead: false,
          permissionsEmpty: true,
          usesActionsCache: false,
          targetRepoVisibility: 'public',
          runnerRepoIsDedicatedPrivate: false,
        },
      )
      expect(Option.getOrUndefined(publicWithoutDedicated)?.reason).toBe(
        'public_repo_requires_dedicated_runner',
      )
    },
  )
})
