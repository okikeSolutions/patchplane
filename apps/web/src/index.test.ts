import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Html, HtmlServer } from 'effect/ui/html'
import { runEffectScenario } from '@patchplane/testing'
import {
  isSafeInboxUrl,
  makeInboxSecurityHeaders,
  renderPhase0InboxStatus,
} from './index.ts'

const HostLabel = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{2,16}$/))
const PathSegment = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,20}$/),
)
const NonceToken = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9+/=]{8,32}$/),
)
const UnsafeScheme = Schema.Literals([
  'javascript:',
  'data:',
  'http:',
  'vbscript:',
])

describe('Phase 0 Pure effect/ui Web Decision Inbox Properties & Scenarios (zero React / Foldkit)', () => {
  it.prop(
    'isSafeInboxUrl accepts all https: and safe root-relative paths and rejects javascript:, data:, http:, and protocol-relative URLs',
    {
      host: HostLabel,
      segment: PathSegment,
      unsafeScheme: UnsafeScheme,
    },
    ({ host, segment, unsafeScheme }) => {
      expect(isSafeInboxUrl(`https://${host}.example.com/${segment}`)).toBe(
        true,
      )
      expect(isSafeInboxUrl(`/${segment}/${host}`)).toBe(true)

      expect(isSafeInboxUrl(`${unsafeScheme}//${host}/${segment}`)).toBe(false)
      expect(isSafeInboxUrl(`${unsafeScheme}${segment}`)).toBe(false)
      expect(isSafeInboxUrl(`//${host}.example.com/${segment}`)).toBe(false)
      expect(isSafeInboxUrl('   ')).toBe(false)
    },
  )

  it.prop(
    'makeInboxSecurityHeaders binds every generated CSP nonce and enforces frame-ancestors none, Permissions-Policy tools=(), and nosniff',
    {
      nonce: NonceToken,
    },
    ({ nonce }) => {
      const headers = makeInboxSecurityHeaders(nonce)
      expect(headers['Content-Security-Policy']).toContain(
        `script-src 'self' 'nonce-${nonce}'`,
      )
      expect(headers['Content-Security-Policy']).toContain(
        "frame-ancestors 'none'",
      )
      expect(headers['Content-Security-Policy']).toContain("object-src 'none'")
      expect(headers['Permissions-Policy']).toBe('tools=()')
      expect(headers['X-Content-Type-Options']).toBe('nosniff')
    },
  )

  it.effect(
    'Given a pure effect/ui/html Decision Inbox status component and request CSP nonce, When HtmlServer renders the component on the server, Then rendering settles with zero server failures, preserves the model state, and emits a section container bound to the nonce',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const setup = yield* given(
            'a pure effect/ui/html status component and a per-request CSP nonce',
            Effect.sync(() => {
              const StatusComponent = Html.component({
                name: 'Phase0Status',
                model: Schema.String,
                message: Schema.Never,
              }).make({
                init: () => 'ok',
                update: ($) => $.model,
                view: (h) =>
                  renderPhase0InboxStatus({
                    h,
                    health: {
                      status: 'ok',
                      service: '@patchplane/web',
                      version: '2.0.0-phase0',
                    },
                  }),
              })
              return { StatusComponent, nonce: 'req-nonce-phase0' }
            }),
          )

          const rendered = yield* when(
            'HtmlServer.renderToHtml executes server-side rendering with the CSP nonce',
            HtmlServer.renderToHtml(
              setup.StatusComponent,
              {},
              { nonce: setup.nonce },
            ),
          )

          yield* then(
            'rendering completes with zero failures, preserves the model state, and attaches the structural container class and CSP nonce',
            Effect.sync(() => {
              expect(rendered.failures).toEqual([])
              expect(rendered.model).toBe('ok')
              expect(rendered.nonce).toBe(setup.nonce)
              expect(rendered.html).toContain('class="pp-inbox-status"')
            }),
          )
        }),
      ),
  )
})
