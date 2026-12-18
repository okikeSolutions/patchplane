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

export const ArchiveViolationReason = Schema.Literals([
  'symlink_forbidden',
  'hardlink_forbidden',
  'special_file_forbidden',
  'absolute_path_forbidden',
  'path_traversal_forbidden',
  'git_directory_forbidden',
  'nul_or_control_char_forbidden',
  'invalid_entry_size',
  'file_count_exceeded',
  'total_bytes_exceeded',
])
export type ArchiveViolationReason = typeof ArchiveViolationReason.Type

export class ArchiveSecurityViolationError extends Schema.TaggedError<
  ArchiveSecurityViolationError,
  { readonly brand: unique symbol }
>()('ArchiveSecurityViolationError', {
  reason: ArchiveViolationReason,
  entryPath: Schema.optional(Schema.NonEmptyString),
}) {}

export const ExtensionResolutionFailureReason = Schema.Literals([
  'pr_head_extension_forbidden',
  'pinned_sha_mismatch',
  'missing_extension_source',
  'invalid_extension_path',
  'extension_origin_mismatch',
  'extension_revoked_on_default_branch',
  'missing_approved_extension_manifest',
])
export type ExtensionResolutionFailureReason =
  typeof ExtensionResolutionFailureReason.Type

export class ExtensionResolutionError extends Schema.TaggedError<
  ExtensionResolutionError,
  { readonly brand: unique symbol }
>()('ExtensionResolutionError', {
  reason: ExtensionResolutionFailureReason,
  extensionPath: Schema.optional(Schema.NonEmptyString),
}) {}

export const OracleViolationReason = Schema.Literals([
  'phase1_contaminated_with_candidate_input',
  'phase2_contaminated_with_metadata',
  'empty_check_intents',
  'duplicate_check_intent',
  'duplicate_oracle_spec',
  'requirement_version_mismatch',
  'frozen_intent_digest_mismatch',
  'unmapped_check_intent',
  'oracle_weakened_or_removed',
  'unknown_adapted_intent',
  'invalid_adapted_target_path',
  'missing_challenge_reason',
  'challenge_parent_not_found',
])
export type OracleViolationReason = typeof OracleViolationReason.Type

export class OracleIntegrityViolationError extends Schema.TaggedError<
  OracleIntegrityViolationError,
  { readonly brand: unique symbol }
>()('OracleIntegrityViolationError', {
  reason: OracleViolationReason,
  intentId: Schema.optional(Schema.NonEmptyString),
}) {}

export const ChallengeViolationReason = Schema.Literals([
  'empty_challenge_reason',
  'regression_check_passes_on_base',
  'challenge_round_cap_exceeded',
  'prior_check_set_not_found',
  'regenerated_check_set_not_found',
  'identical_check_set_digest',
])
export type ChallengeViolationReason = typeof ChallengeViolationReason.Type

export class ChallengeValidationError extends Schema.TaggedError<
  ChallengeValidationError,
  { readonly brand: unique symbol }
>()('ChallengeValidationError', {
  reason: ChallengeViolationReason,
}) {}

export const BudgetDeniedReason = Schema.Literals([
  'budget_not_initialized',
  'installation_mismatch',
  'fork_pr_unapproved',
  'first_time_contributor_unapproved',
  'change_request_cap_exceeded',
  'organization_cap_exceeded',
  'installation_cap_exceeded',
  'active_time_exceeded',
  'challenge_round_cap_exceeded',
  'reservation_not_found',
  'reservation_already_settled',
  'invalid_budget_amount',
])
export type BudgetDeniedReason = typeof BudgetDeniedReason.Type

export class BudgetDeniedError extends Schema.TaggedError<
  BudgetDeniedError,
  { readonly brand: unique symbol }
>()('BudgetDeniedError', {
  reason: BudgetDeniedReason,
  changeRequestKey: ChangeRequestKey,
}) {}

export class ReportPublicationFenceError extends Schema.TaggedError<
  ReportPublicationFenceError,
  { readonly brand: unique symbol }
>()('ReportPublicationFenceError', {
  changeRequestKey: ChangeRequestKey,
  attemptedVersion: Schema.Int,
  publishedVersion: Schema.Int,
}) {}
