import * as Schema from 'effect/Schema'
import {
  AttemptId,
  ChangeRequestKey,
  CommandId,
  InterfaceSurface,
} from './ids.ts'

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

export const AuthorizationDeniedReason = Schema.Literals([
  'tenant_mismatch',
  'invalid_entity_key',
  'surface_action_forbidden',
  'action_kind_mismatch',
  'command_not_pending',
  'missing_repo_authority',
  'stale_github_permission',
  'webauthn_required',
  'challenge_invalid_or_expired',
  'challenge_ttl_exceeded',
  'challenge_digest_mismatch',
  'webauthn_user_verification_required',
  'webauthn_rp_id_mismatch',
  'webauthn_sign_count_rollback',
  'grant_invalid_or_revoked',
  'grant_scope_mismatch',
  'disallowed_config_key',
  'subscriber_revoked',
])
export type AuthorizationDeniedReason = typeof AuthorizationDeniedReason.Type

export class AuthorizationDeniedError extends Schema.TaggedError<
  AuthorizationDeniedError,
  { readonly brand: unique symbol }
>()('AuthorizationDeniedError', {
  reason: AuthorizationDeniedReason,
  surface: InterfaceSurface,
}) {}

export class StaleVersionConflictError extends Schema.TaggedError<
  StaleVersionConflictError,
  { readonly brand: unique symbol }
>()('StaleVersionConflictError', {
  expectedVersion: Schema.Int,
  actualVersion: Schema.Int,
}) {}

export class ActiveAttemptConflictError extends Schema.TaggedError<
  ActiveAttemptConflictError,
  { readonly brand: unique symbol }
>()('ActiveAttemptConflictError', {
  changeRequestKey: ChangeRequestKey,
  activeAttemptId: AttemptId,
  activeGeneration: Schema.Int,
}) {}

export class CommandNotFoundError extends Schema.TaggedError<
  CommandNotFoundError,
  { readonly brand: unique symbol }
>()('CommandNotFoundError', {
  commandId: CommandId,
}) {}

export class StoragePersistenceError extends Schema.TaggedError<
  StoragePersistenceError,
  { readonly brand: unique symbol }
>()('StoragePersistenceError', {
  operation: Schema.NonEmptyString,
  errorTag: Schema.NonEmptyString,
}) {}
