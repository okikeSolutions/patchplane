import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Fn from 'effect/Function'
import * as Predicate from 'effect/Predicate'
import * as Rec from 'effect/Record'
import * as Redacted from 'effect/Redacted'
import * as Str from 'effect/String'
import { TelemetryRedactionViolationError } from '@patchplane/domain/errors'

export const REDACTED_PLACEHOLDER = '[REDACTED]'
const MAX_STRING_LENGTH = 512
const MAX_DEPTH = 6

const SENSITIVE_KEY_EXACT = new Set([
  'mcp.session.id',
  'mcp-session-id',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-hub-signature-256',
  'x-daytona-preview-token',
  'diff',
  'patch',
  'prompt',
  'raw_payload',
  'rawpayload',
  'body',
  'request_body',
  'response_body',
])

const SENSITIVE_KEY_FRAGMENTS: ReadonlyArray<string> = [
  'token',
  'secret',
  'password',
  'passwd',
  'apikey',
  'api_key',
  'api-key',
  'private_key',
  'privatekey',
  'credential',
  'presigned',
  'signature',
  'session_id',
  'sessionid',
  'session.id',
  'cookie',
  'authorization',
]

interface SecretPattern {
  readonly name: string
  readonly regex: RegExp
}

const SECRET_VALUE_PATTERNS: ReadonlyArray<SecretPattern> = [
  { name: 'bearer_header', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { name: 'basic_auth_header', regex: /\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/i },
  {
    name: 'cookie_header',
    regex: /\b(?:Set-)?Cookie\s*:\s*[^\r\n;]{4,}/i,
  },
  {
    name: 'jwt_token',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    name: 'github_token',
    regex:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  { name: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    name: 'presigned_url_signature',
    regex:
      /[?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|Signature|sig)=[^&\s]+/i,
  },
  {
    name: 'postgres_credentials_uri',
    regex: /\bpostgres(?:ql)?:\/\/[^:\s/@]+:[^@\s/]+@/i,
  },
  {
    name: 'provider_secret_key',
    regex:
      /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|dtn_[A-Za-z0-9_-]{16,}|phc_[A-Za-z0-9_-]{16,})\b/,
  },
  {
    name: 'mcp_session_id_key',
    regex:
      /(?:"mcp[.-]session[.-]id"\s*:\s*"(?!\[REDACTED\])[^"]+"|\bmcp[.-]session[.-]id\s*[:=]\s*(?!\[REDACTED\])[^\s,;"]+)/i,
  },
]

export const isSensitiveTelemetryKey = (key: string): boolean => {
  const lower = Str.toLowerCase(Str.trim(key))
  if (SENSITIVE_KEY_EXACT.has(lower)) return true
  for (const fragment of SENSITIVE_KEY_FRAGMENTS) {
    if (Str.includes(fragment)(lower)) return true
  }
  return false
}

export const sanitizeTelemetryString = (value: string): string => {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.regex.test(value)) {
      return REDACTED_PLACEHOLDER
    }
  }
  if (value.length > MAX_STRING_LENGTH) {
    return `${Str.slice(0, MAX_STRING_LENGTH)(value)}…[TRUNCATED]`
  }
  return value
}

const sanitizeValueAtDepth = (value: unknown, depth: number): unknown => {
  if (Redacted.isRedacted(value)) {
    return REDACTED_PLACEHOLDER
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return value
  }
  if (typeof value === 'string') {
    return sanitizeTelemetryString(value)
  }
  if (depth >= MAX_DEPTH) {
    return '[MAX_DEPTH]'
  }
  if (Arr.isArray(value)) {
    return Arr.map(value.slice(0, 50), (item) =>
      sanitizeValueAtDepth(item, depth + 1),
    )
  }
  if (Predicate.isReadonlyObject(value)) {
    return sanitizeRecordAtDepth(value, depth + 1)
  }
  return '[UNSUPPORTED]'
}

const sanitizeRecordAtDepth = (
  record: Readonly<Record<string, unknown>>,
  depth: number,
): Readonly<Record<string, unknown>> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Rec.toEntries(record)) {
    if (isSensitiveTelemetryKey(key)) {
      out[key] = REDACTED_PLACEHOLDER
    } else {
      out[key] = sanitizeValueAtDepth(value, depth)
    }
  }
  return out
}

export const sanitizeTelemetryValue = (value: unknown): unknown =>
  sanitizeValueAtDepth(value, 0)

export const sanitizeTelemetryRecord = (
  record: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => sanitizeRecordAtDepth(record, 0)

/**
 * CI and runtime secret-pattern scanner (ADR 0012 / ADR 0013 / S-20).
 * Fails with `TelemetryRedactionViolationError` if any secret pattern or
 * unredacted `mcp.session.id` appears in serialized telemetry output.
 */
export const scanSerializedTelemetryForSecrets: {
  (
    location: string,
  ): (
    serialized: string,
  ) => Effect.Effect<void, TelemetryRedactionViolationError>
  (
    serialized: string,
    location: string,
  ): Effect.Effect<void, TelemetryRedactionViolationError>
} = Fn.dual(
  2,
  (
    serialized: string,
    location: string,
  ): Effect.Effect<void, TelemetryRedactionViolationError> =>
    Effect.suspend(() => {
      for (const pattern of SECRET_VALUE_PATTERNS) {
        if (pattern.regex.test(serialized)) {
          return Effect.fail(
            TelemetryRedactionViolationError.make({
              location,
              matchedRule: pattern.name,
            }),
          )
        }
      }
      return Effect.void
    }),
)
