import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

const SafeBigInt = Schema.BigInt.check(
  Schema.isGreaterThanOrEqualToBigInt(MIN_SAFE_BIGINT),
  Schema.isLessThanOrEqualToBigInt(MAX_SAFE_BIGINT),
)

const SafeIntFromBigInt = SafeBigInt.pipe(
  Schema.decodeTo(
    Schema.Int,
    SchemaTransformation.transform({
      decode: (value) => Number(value),
      encode: (value) => BigInt(value),
    }),
  ),
)

const SafeIntFromDecimalString = Schema.String.check(
  Schema.isPattern(/^-?[0-9]+$/),
).pipe(
  Schema.decodeTo(
    SafeBigInt,
    SchemaTransformation.transform({
      decode: (value) => BigInt(value),
      encode: (value) => value.toString(10),
    }),
  ),
  Schema.decodeTo(
    Schema.Int,
    SchemaTransformation.transform({
      decode: (value) => Number(value),
      encode: (value) => BigInt(value),
    }),
  ),
)

/**
 * Decodes PostgreSQL `BIGINT` (`int8`) columns safely across native JS `bigint`
 * (`@effect/sql-pg@4.2.1` binary codec), decimal strings, and JS safe integers,
 * failing closed whenever a value exceeds `±Number.MAX_SAFE_INTEGER` so no
 * silent rounding or truncation can occur.
 */
export const PgBigIntSafeInt = Schema.Union([
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(Number.MIN_SAFE_INTEGER),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  SafeIntFromBigInt,
  SafeIntFromDecimalString,
])

export const PgBigIntNonNegInt = PgBigIntSafeInt.pipe(
  Schema.decodeTo(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
)

export const PgBigIntPosInt = PgBigIntSafeInt.pipe(
  Schema.decodeTo(Schema.Int.check(Schema.isGreaterThan(0))),
)
