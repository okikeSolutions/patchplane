import * as Schema from 'effect/Schema'
import {
  AuthorizationReceiptId,
  ChangeRequestKey,
  InterfaceSurface,
  OrganizationId,
} from '@patchplane/domain/ids'

/**
 * Reference-only command envelope passed to `ChangeRequestEntity` (ADR 0011 / S-06).
 * Raw payloads, untrusted PR text, and credentials never cross cluster RPC envelopes.
 */
export const ChangeRequestCommandRef = Schema.Struct({
  commandId: Schema.NonEmptyString,
  organizationId: OrganizationId,
  changeRequestKey: ChangeRequestKey,
  surface: InterfaceSurface,
  authorizationReceiptId: Schema.optional(AuthorizationReceiptId),
})
export type ChangeRequestCommandRef = typeof ChangeRequestCommandRef.Type

export const TelemetryAnalyticsEvent = Schema.Struct({
  uuid: Schema.NonEmptyString,
  event: Schema.NonEmptyString,
  capturedAt: Schema.NonEmptyString,
  distinctId: Schema.NonEmptyString,
  properties: Schema.Record(Schema.String, Schema.Unknown),
})
export type TelemetryAnalyticsEvent = typeof TelemetryAnalyticsEvent.Type

export const TelemetryAnalyticsBatch = Schema.Struct({
  apiKey: Schema.NonEmptyString,
  batch: Schema.Array(TelemetryAnalyticsEvent),
})
export type TelemetryAnalyticsBatch = typeof TelemetryAnalyticsBatch.Type

export const HealthCheckResponse = Schema.Struct({
  status: Schema.Literal('ok'),
  service: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
})
export type HealthCheckResponse = typeof HealthCheckResponse.Type
