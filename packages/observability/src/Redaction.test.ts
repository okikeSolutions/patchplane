import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import {
  REDACTED_PLACEHOLDER,
  sanitizeTelemetryRecord,
  scanSerializedTelemetryForSecrets,
} from './Redaction.ts'

const encodeUnknownJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
)

const TokenSegment = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{16,32}$/),
)
const HexSignature = Schema.String.check(Schema.isPattern(/^[a-f0-9]{12,32}$/))
const SafeLabel = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{3,20}$/))
const LeakKind = Schema.Literals([
  'bearer_header',
  'basic_auth_header',
  'cookie_header',
  'github_token',
  'presigned_url_signature',
  'mcp_session_id_key',
  'mcp_session_id_plain',
])

describe('Normative Redaction Firewall & Secret-Pattern Scanner Properties (ADR 0012 / ADR 0013 / S-20)', () => {
  it.effect.prop(
    'sanitizeTelemetryRecord strips all generated credentials, Redacted values, mcp.session.id, presigned URLs, and nested diffs while preserving safe metadata and passing the secret scanner',
    {
      sessionId: TokenSegment,
      bearerToken: TokenSegment,
      cookieVal: TokenSegment,
      virtualKey: TokenSegment,
      amzSig: HexSignature,
      dbPass: TokenSegment,
      ghSuffix: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{24,36}$/)),
      safeAttempt: SafeLabel,
      safeStatus: SafeLabel,
    },
    ({
      sessionId,
      bearerToken,
      cookieVal,
      virtualKey,
      amzSig,
      dbPass,
      ghSuffix,
      safeAttempt,
      safeStatus,
    }) =>
      Effect.gen(function* () {
        const sanitized = sanitizeTelemetryRecord({
          'mcp.session.id': `sess_${sessionId}`,
          authorization: `Bearer ${bearerToken}`,
          cookie: `wos_session=${cookieVal}`,
          virtualKey: Redacted.make(`sk-live-${virtualKey}`),
          artifactUrl: `https://r2.example.com/apk?X-Amz-Signature=${amzSig}`,
          dbUri: `postgresql://app:${dbPass}@ep-cool.neon.tech/patchplane`,
          ghToken: `ghs_${ghSuffix}`,
          safeField: safeAttempt,
          nested: {
            diff: `+const secret = "${bearerToken}"`,
            status: safeStatus,
          },
        })

        expect(sanitized['mcp.session.id']).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.authorization).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.cookie).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.virtualKey).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.artifactUrl).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.dbUri).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.ghToken).toBe(REDACTED_PLACEHOLDER)
        expect(sanitized.safeField).toBe(safeAttempt)
        expect(sanitized.nested).toEqual({
          diff: REDACTED_PLACEHOLDER,
          status: safeStatus,
        })

        const serialized = yield* encodeUnknownJson(sanitized)
        expect(serialized).not.toContain(sessionId)
        expect(serialized).not.toContain(bearerToken)
        expect(serialized).not.toContain(cookieVal)
        expect(serialized).not.toContain(virtualKey)
        expect(serialized).not.toContain(amzSig)
        expect(serialized).not.toContain(dbPass)
        expect(serialized).not.toContain(ghSuffix)

        yield* scanSerializedTelemetryForSecrets(serialized, 'redaction-prop')
      }),
  )

  it.effect.prop(
    'scanSerializedTelemetryForSecrets fails closed whenever any generated secret or unredacted mcp.session.id appears in serialized telemetry',
    {
      kind: LeakKind,
      secretBody: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{20,32}$/)),
    },
    ({ kind, secretBody }) =>
      Effect.gen(function* () {
        const payload = Match.value(kind).pipe(
          Match.when(
            'bearer_header',
            () => `{"header":"Bearer ${secretBody}"}`,
          ),
          Match.when(
            'basic_auth_header',
            () => `{"header":"Basic ${secretBody}/=="}`,
          ),
          Match.when(
            'cookie_header',
            () => `{"raw":"Cookie: wos_session=${secretBody}"}`,
          ),
          Match.when('github_token', () => `{"token":"ghp_${secretBody}"}`),
          Match.when(
            'presigned_url_signature',
            () =>
              `{"url":"https://s3.test/a?X-Amz-Security-Token=${secretBody}"}`,
          ),
          Match.when(
            'mcp_session_id_key',
            () => `{"mcp.session.id":"raw-session-${secretBody}"}`,
          ),
          Match.when(
            'mcp_session_id_plain',
            () => `mcp-session-id: raw-session-${secretBody}`,
          ),
          Match.exhaustive,
        )

        const exit = yield* Effect.exit(
          scanSerializedTelemetryForSecrets(payload, 'scanner-prop'),
        )
        expect(Exit.isFailure(exit)).toBe(true)
      }),
  )
})
