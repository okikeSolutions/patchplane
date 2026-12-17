import * as Arr from 'effect/Array'
import * as Str from 'effect/String'
import { Html } from 'effect/ui/html'
import type { HealthCheckResponse } from '@patchplane/contracts/schemas'
import type { InterfaceSurface } from '@patchplane/domain/ids'
import { sanitizeTelemetryString } from '@patchplane/observability/Redaction'

export const WEB_INBOX_SURFACE: InterfaceSurface = 'web_inbox'

/**
 * Normative security headers for the hosted pure `effect/ui` Web Decision Inbox
 * (ADR 0011 / S-09 / S-22). `Permissions-Policy: tools=()` is defense-in-depth;
 * server-verified WebAuthn step-up is the authorization boundary.
 */
export const makeInboxSecurityHeaders = (
  nonce: string,
): Readonly<Record<string, string>> => ({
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

/**
 * Strict URL allowlist for untrusted PR/report links rendered in `effect/ui/html`
 * (ADR 0011 / S-09: `effect/ui/html` permits `data:` URLs by default, so Patchplane
 * explicitly allows only `https:` or safe root-relative paths).
 */
export const isSafeInboxUrl = (rawUrl: string): boolean => {
  const trimmed = Str.trim(rawUrl)
  if (trimmed === '') return false
  if (Str.startsWith('/')(trimmed) && !Str.startsWith('//')(trimmed)) {
    return true
  }
  return /^https:\/\/[^\s]+$/i.test(trimmed)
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
        `${sanitizeTelemetryString(input.health.service)} · ${sanitizeTelemetryString(input.health.version)} · ${input.health.status}`,
      ),
    )
