import * as Schema from 'effect/Schema'
import {
  AttemptId,
  BudgetReservationId,
  ChangeRequestKey,
  InstallationId,
  OrganizationId,
} from './ids.ts'

/** Default 30-minute active execution ceiling excluding durable waits (ADR 0012 §3.4). */
export const DEFAULT_MAX_ACTIVE_EXECUTION_MS = 30 * 60 * 1_000

/** Default rolling window for org/installation budget ledgers (24 hours). */
export const DEFAULT_ORG_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1_000

export const PrTrustOrigin = Schema.Literals([
  'same_repo_member',
  'external_fork',
  'first_time_contributor',
])
export type PrTrustOrigin = typeof PrTrustOrigin.Type

export const BudgetReservationKind = Schema.Literals([
  'llm_derivation',
  'llm_adaptation',
  'sandbox_execution',
  'android_kvm',
])
export type BudgetReservationKind = typeof BudgetReservationKind.Type

export const BudgetReservationStatus = Schema.Literals([
  'reserved',
  'settled',
  'cancelled_settled_confirmed',
  'cancelled_kept_reserve',
])
export type BudgetReservationStatus = typeof BudgetReservationStatus.Type

export const BudgetPolicy = Schema.Struct({
  changeRequestCapMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
  organizationRollingCapMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
  installationRollingCapMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
  rollingWindowMs: Schema.Int.check(Schema.isGreaterThan(0)),
  maxActiveExecutionMs: Schema.Int.check(Schema.isGreaterThan(0)),
  maxChallengeRounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  requireApprovalForForkPr: Schema.Boolean,
  requireApprovalForFirstTimeContributor: Schema.Boolean,
})
export type BudgetPolicy = typeof BudgetPolicy.Type

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  changeRequestCapMicroCents: 5_000_000,
  installationRollingCapMicroCents: 50_000_000,
  organizationRollingCapMicroCents: 100_000_000,
  rollingWindowMs: DEFAULT_ORG_BUDGET_WINDOW_MS,
  maxActiveExecutionMs: DEFAULT_MAX_ACTIVE_EXECUTION_MS,
  maxChallengeRounds: 3,
  requireApprovalForForkPr: true,
  requireApprovalForFirstTimeContributor: true,
}

export const ChangeRequestBudgetState = Schema.Struct({
  organizationId: OrganizationId,
  installationId: InstallationId,
  changeRequestKey: ChangeRequestKey,
  prTrustOrigin: PrTrustOrigin,
  requireApprovalForForkPr: Schema.Boolean,
  requireApprovalForFirstTimeContributor: Schema.Boolean,
  forkExecutionApproved: Schema.Boolean,
  capMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
  spentMicroCents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reservedMicroCents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxActiveExecutionMs: Schema.Int.check(Schema.isGreaterThan(0)),
  activeExecutionMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxChallengeRounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  challengeRoundsUsed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAtMs: Schema.Finite,
})
export type ChangeRequestBudgetState = typeof ChangeRequestBudgetState.Type

export const BudgetReservationRecord = Schema.Struct({
  reservationId: BudgetReservationId,
  organizationId: OrganizationId,
  installationId: InstallationId,
  changeRequestKey: ChangeRequestKey,
  attemptId: AttemptId,
  kind: BudgetReservationKind,
  reservedMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
  settledMicroCents: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  orgWindowStartMs: Schema.Finite,
  installationWindowStartMs: Schema.Finite,
  status: BudgetReservationStatus,
  createdAtMs: Schema.Finite,
  settledAtMs: Schema.optional(Schema.Finite),
})
export type BudgetReservationRecord = typeof BudgetReservationRecord.Type

export const ActiveTimeAccumulationResult = Schema.Struct({
  changeRequestKey: ChangeRequestKey,
  activeExecutionMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  remainingActiveMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type ActiveTimeAccumulationResult =
  typeof ActiveTimeAccumulationResult.Type
