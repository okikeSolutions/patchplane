import * as Schema from 'effect/Schema'

export const HealthCheckResponse = Schema.Struct({
  status: Schema.Literal('ok'),
  service: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
})
export type HealthCheckResponse = typeof HealthCheckResponse.Type
