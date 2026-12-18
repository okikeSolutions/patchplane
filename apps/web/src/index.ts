import * as Arr from 'effect/Array'
import * as Match from 'effect/Match'
import * as Num from 'effect/Number'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { Html } from 'effect/ui/html'
import type { HealthCheckResponse } from '@patchplane/contracts/schemas'
import { DomainValidationError } from '@patchplane/domain/errors'
import type { InterfaceSurface } from '@patchplane/domain/ids'
import { sanitizeTelemetryString } from '@patchplane/observability/Redaction'

export const WEB_INBOX_SURFACE: InterfaceSurface = 'web_inbox'

const CSP_NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{8,128}$/
const HOSTILE_BIDI_PATTERN = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

const decodeHttpsUrl = Schema.decodeUnknownOption(Schema.URLFromString)

const charCodeAtOrZero = (value: string, index: number): number =>
  Option.getOrElse(Str.charCodeAt(index)(value), () => 0)

const isCsiFinalByte = Num.between({ minimum: 0x40, maximum: 0x7e })

const hasControlOrWhitespace = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = charCodeAtOrZero(value, i)
    if (code <= 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

const stripAnsiEscapes = (value: string): string => {
  let out = ''
  let i = 0
  while (i < value.length) {
    const code = charCodeAtOrZero(value, i)
    if (code === 0x1b) {
      const next = charCodeAtOrZero(value, i + 1)
      if (next === 0x5b) {
        // CSI sequence: ESC [ ... final byte 0x40..0x7E
        i += 2
        while (i < value.length) {
          const c = charCodeAtOrZero(value, i)
          i += 1
          if (isCsiFinalByte(c)) {
            break
          }
        }
        continue
      }
      if (next === 0x5d) {
        // OSC sequence: ESC ] ... BEL (0x07) or ST (ESC \)
        i += 2
        while (i < value.length) {
          const c = charCodeAtOrZero(value, i)
          if (c === 0x07) {
            i += 1
            break
          }
          if (c === 0x1b && charCodeAtOrZero(value, i + 1) === 0x5c) {
            i += 2
            break
          }
          i += 1
        }
        continue
      }
      i += 2
      continue
    }
    out += Str.slice(i, i + 1)(value)
    i += 1
  }
  return out
}

/**
 * Neutralizes Trojan Source Unicode bidirectional overrides and ANSI terminal
 * escape sequences in untrusted text before rendering in `effect/ui/html`
 * (ADR 0012 §1.5 / S-09).
 */
export const sanitizeHostileText = (raw: string): string => {
  const withoutAnsi = stripAnsiEscapes(raw)
  const withoutBidi = Str.replace(HOSTILE_BIDI_PATTERN, '')(withoutAnsi)
  return sanitizeTelemetryString(withoutBidi)
}

/**
 * Normative security headers for the hosted pure `effect/ui` Web Decision Inbox
 * (ADR 0011 / S-09 / S-22). Validates the CSP nonce strictly so malformed
 * values cannot inject CSP directives or CRLF headers.
 */
export const makeInboxSecurityHeaders = (
  nonce: string,
): Result.Result<Readonly<Record<string, string>>, DomainValidationError> => {
  if (!CSP_NONCE_PATTERN.test(nonce)) {
    return Result.fail(
      DomainValidationError.make({
        field: 'nonce',
        reason: 'invalid_csp_nonce',
      }),
    )
  }
  return Result.succeed({
    'Content-Security-Policy': Arr.join(
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}'`,
        "object-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ],
      '; ',
    ),
    'Permissions-Policy': 'tools=()',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  })
}

/**
 * Strict URL allowlist for untrusted PR/report links rendered in `effect/ui/html`
 * (ADR 0011 / S-09). Rejects backslashes, control characters, whitespace,
 * embedded credentials, protocol-relative URLs (`//`, `/\`, `/\t/`), and any
 * scheme other than `https:` or safe root-relative paths.
 */
export const isSafeInboxUrl = (rawUrl: string): boolean => {
  const trimmed = Str.trim(rawUrl)
  return Match.value({
    invalidChars:
      trimmed === '' ||
      Str.includes('\\')(trimmed) ||
      hasControlOrWhitespace(trimmed),
    protocolRelative: Str.startsWith('//')(trimmed),
    rootRelative: Str.startsWith('/')(trimmed),
  }).pipe(
    Match.when({ invalidChars: true }, () => false),
    Match.when({ protocolRelative: true }, () => false),
    Match.when({ rootRelative: true }, () =>
      Option.exists(
        decodeHttpsUrl(`https://inbox.invalid${trimmed}`),
        (resolved) =>
          resolved.origin === 'https://inbox.invalid' &&
          resolved.username === '' &&
          resolved.password === '',
      ),
    ),
    Match.orElse(() =>
      Option.exists(
        decodeHttpsUrl(trimmed),
        (parsed) =>
          parsed.protocol === 'https:' &&
          parsed.hostname.length > 0 &&
          parsed.username === '' &&
          parsed.password === '',
      ),
    ),
  )
}

/**
 * Pure `effect/ui/html` Phase-0 status view (zero React, zero Foldkit).
 *
 * @stability experimental
 */
export const renderPhase0InboxStatus = <Msg>(input: {
  readonly h: Html.H<Msg>
  readonly health: HealthCheckResponse
}) =>
  input.h.section
    .class('pp-inbox-status')
    .children(
      input.h.h1.children('Patchplane Decision Inbox'),
      input.h.p.children(
        `${sanitizeHostileText(input.health.service)} · ${sanitizeHostileText(input.health.version)} · ${input.health.status}`,
      ),
    )
