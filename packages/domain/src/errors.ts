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

export const SandboxViolationReason = Schema.Literals([
  'egress_host_forbidden',
  'execution_egress_must_block_all',
  'authoring_external_provider_requires_webauthn',
  'authoring_external_provider_requires_host_scoped_secret',
  'long_lived_credential_forbidden_in_sandbox',
  'public_sandbox_forbidden',
  'invalid_ttl_or_autodelete',
  'quarantined_resource_reuse_forbidden',
  'deletion_unconfirmed',
  'owner_label_mismatch',
  'provider_unavailable',
])
export type SandboxViolationReason = typeof SandboxViolationReason.Type

export class SandboxSecurityError extends Schema.TaggedError<
  SandboxSecurityError,
  { readonly brand: unique symbol }
>()('SandboxSecurityError', {
  reason: SandboxViolationReason,
  sandboxId: Schema.optional(Schema.NonEmptyString),
  detail: Schema.optional(Schema.NonEmptyString),
}) {}

export const MeteringErrorReason = Schema.Literals([
  'virtual_key_not_found',
  'virtual_key_revoked',
  'virtual_key_expired',
  'virtual_key_scope_mismatch',
  'upstream_provider_error',
  'cancelled_usage_unconfirmed',
  'stop_rate_limited',
  'stop_conflicted_session_forbidden',
])
export type MeteringErrorReason = typeof MeteringErrorReason.Type

export class MeteringGatewayError extends Schema.TaggedError<
  MeteringGatewayError,
  { readonly brand: unique symbol }
>()('MeteringGatewayError', {
  reason: MeteringErrorReason,
}) {}

export const DeviceVerificationViolationReason = Schema.Literals([
  'pr_head_checkout_forbidden',
  'non_default_branch_dispatch_forbidden',
  'non_empty_workflow_permissions',
  'actions_cache_forbidden',
  'public_repo_requires_dedicated_runner',
  'forbidden_driver_primitive',
  'redemption_nonce_invalid_or_expired',
  'redemption_nonce_already_consumed',
  'redemption_payload_too_large',
  'callback_provenance_mismatch',
  'callback_digest_mismatch',
])
export type DeviceVerificationViolationReason =
  typeof DeviceVerificationViolationReason.Type

export class DeviceVerificationSecurityError extends Schema.TaggedError<
  DeviceVerificationSecurityError,
  { readonly brand: unique symbol }
>()('DeviceVerificationSecurityError', {
  reason: DeviceVerificationViolationReason,
  detail: Schema.optional(Schema.NonEmptyString),
}) {}

/**
 * Fixed domain error tag persisted into `effect/workflow` / DO SQLite journals
 * (ADR 0011 §2 / S-20). Carries ONLY fixed tags — never raw provider causes,
 * stack traces, secrets, or untrusted text.
 */
export const WorkflowControlErrorTag = Schema.Literals([
  'source_fetch_failed',
  'archive_security_violation',
  'extension_resolution_failed',
  'budget_denied',
  'oracle_integrity_violation',
  'sandbox_security_violation',
  'metering_failed',
  'device_verification_security_violation',
  'authorization_denied',
  'storage_persistence_failed',
  'infrastructure_retry_exhausted',
  'cleanup_failed_quarantined',
  'queue_dead_lettered',
])
export type WorkflowControlErrorTag = typeof WorkflowControlErrorTag.Type

export class WorkflowControlError extends Schema.TaggedError<
  WorkflowControlError,
  { readonly brand: unique symbol }
>()('WorkflowControlError', {
  tag: WorkflowControlErrorTag,
}) {}
