import * as Schema from 'effect/Schema'

export class DomainValidationError extends Schema.TaggedError<
  DomainValidationError,
  { readonly brand: unique symbol }
>()('DomainValidationError', {
  field: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
}) {}

export class TelemetryRedactionViolationError extends Schema.TaggedError<
  TelemetryRedactionViolationError,
  { readonly brand: unique symbol }
>()('TelemetryRedactionViolationError', {
  location: Schema.NonEmptyString,
  matchedRule: Schema.NonEmptyString,
}) {}
