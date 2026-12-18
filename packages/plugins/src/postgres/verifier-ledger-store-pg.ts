import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { SqlClient, SqlSchema } from 'effect/sql'
import {
  VerifierLedgerStore,
  type VerifierLedgerStoreShape,
} from '@patchplane/core/ports/VerifierLedgerStore'
import { projectPatchReportPure } from '@patchplane/core/services/PatchReportProjector'
import {
  BudgetReservationKind,
  type BudgetReservationRecord,
  BudgetReservationStatus,
  type ChangeRequestBudgetState,
  PrTrustOrigin,
} from '@patchplane/domain/budget'
import {
  BudgetDeniedError,
  ReportPublicationFenceError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import {
  ArtifactId,
  AttemptId,
  AttemptOutcome,
  BudgetReservationId,
  ChallengeId,
  ChangeRequestKey,
  CommitSha,
  DerivedCheckSetId,
  InstallationId,
  OrganizationId,
  parseChangeRequestKey,
  Sha256Hex,
  UserId,
} from '@patchplane/domain/ids'
import {
  ArtifactAvailability,
  computePatchReportContentDigest,
  type ForgePublicationRecord,
  ForgePublicationTargetKind,
  PatchReportSnapshot,
  type ReportArtifactRef,
} from '@patchplane/domain/report'
import {
  AdaptedCheckBinding,
  AssuranceClass,
  type ChallengeLineageEntry,
  type DerivedCheckSet,
} from '@patchplane/domain/verifier'
import {
  PgBigIntNonNegInt,
  PgBigIntPosInt,
  PgBigIntSafeInt,
} from './pg-codecs.ts'
import { withTenantTransaction } from './rls.ts'

const BindingsArraySchema = Schema.NonEmptyArray(AdaptedCheckBinding)
const BindingsJsonSchema = Schema.fromJsonString(BindingsArraySchema)
const encodeBindingsJson = Schema.encodeEffect(BindingsJsonSchema)
const decodeBindingsJson = Schema.decodeUnknownEffect(BindingsJsonSchema)

const SnapshotJsonSchema = Schema.fromJsonString(PatchReportSnapshot)
const encodeSnapshotJson = Schema.encodeEffect(SnapshotJsonSchema)
const decodeSnapshotJson = Schema.decodeUnknownEffect(SnapshotJsonSchema)

const BudgetRowSchema = Schema.Struct({
  organization_id: OrganizationId,
  installation_id: InstallationId,
  change_request_key: ChangeRequestKey,
  pr_trust_origin: PrTrustOrigin,
  require_approval_for_fork_pr: Schema.Boolean,
  require_approval_for_first_time_contributor: Schema.Boolean,
  fork_execution_approved: Schema.Boolean,
  cap_micro_cents: PgBigIntPosInt,
  spent_micro_cents: PgBigIntNonNegInt,
  reserved_micro_cents: PgBigIntNonNegInt,
  max_active_execution_ms: PgBigIntPosInt,
  active_execution_ms: PgBigIntNonNegInt,
  max_challenge_rounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  challenge_rounds_used: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updated_at_ms: PgBigIntSafeInt,
})
type BudgetRow = typeof BudgetRowSchema.Type

const ReservationRowSchema = Schema.Struct({
  reservation_id: BudgetReservationId,
  organization_id: OrganizationId,
  installation_id: InstallationId,
  change_request_key: ChangeRequestKey,
  attempt_id: AttemptId,
  kind: BudgetReservationKind,
  reserved_micro_cents: PgBigIntPosInt,
  settled_micro_cents: Schema.NullOr(PgBigIntNonNegInt),
  org_window_start_ms: PgBigIntSafeInt,
  installation_window_start_ms: PgBigIntSafeInt,
  status: BudgetReservationStatus,
  created_at_ms: PgBigIntSafeInt,
  settled_at_ms: Schema.NullOr(PgBigIntSafeInt),
})
type ReservationRow = typeof ReservationRowSchema.Type

const DerivedCheckSetRowSchema = Schema.Struct({
  check_set_id: DerivedCheckSetId,
  digest: Sha256Hex,
  requirement_version: Schema.Int.check(Schema.isGreaterThan(0)),
  base_sha: CommitSha,
  frozen_intent_digest: Sha256Hex,
  bindings_json: Schema.NonEmptyString,
  challenge_parent_digest: Schema.NullOr(Sha256Hex),
  challenge_reason: Schema.NullOr(Schema.NonEmptyString),
})
type DerivedCheckSetRow = typeof DerivedCheckSetRowSchema.Type

const ChallengeRowSchema = Schema.Struct({
  challenge_id: ChallengeId,
  prior_check_set_digest: Sha256Hex,
  prior_outcome: AttemptOutcome,
  reason: Schema.NonEmptyString,
  regenerated_check_set_digest: Sha256Hex,
  challenged_by_user_id: UserId,
  challenged_at_ms: PgBigIntSafeInt,
})

const ArtifactRowSchema = Schema.Struct({
  artifact_id: ArtifactId,
  change_request_key: ChangeRequestKey,
  label: Schema.NonEmptyString,
  sha256: Sha256Hex,
  byte_size: PgBigIntNonNegInt,
  availability: ArtifactAvailability,
  assurance_class: AssuranceClass,
  producer_attribution: Schema.NonEmptyString,
  expires_at_ms: PgBigIntSafeInt,
})
type ArtifactRow = typeof ArtifactRowSchema.Type

const ReportRowSchema = Schema.Struct({
  snapshot_json: Schema.NonEmptyString,
})

const PublicationRowSchema = Schema.Struct({
  organization_id: OrganizationId,
  change_request_key: ChangeRequestKey,
  target_kind: ForgePublicationTargetKind,
  external_id: Schema.NonEmptyString,
  published_report_version: Schema.Int.check(Schema.isGreaterThan(0)),
  published_at_ms: PgBigIntSafeInt,
})

const WindowStartRowSchema = Schema.Struct({
  window_start_ms: PgBigIntSafeInt,
})

const KeyOnlyRowSchema = Schema.Struct({
  k: Schema.NonEmptyString,
})

const VersionOnlyRowSchema = Schema.Struct({
  published_report_version: Schema.Int.check(Schema.isGreaterThan(0)),
})

const toStorageError =
  (operation: string) =>
  (error: { readonly _tag?: string }): StoragePersistenceError =>
    StoragePersistenceError.make({
      operation,
      errorTag: error._tag ?? 'SqlPersistenceError',
    })

const mapBudgetRow = (row: BudgetRow): ChangeRequestBudgetState => ({
  organizationId: row.organization_id,
  installationId: row.installation_id,
  changeRequestKey: row.change_request_key,
  prTrustOrigin: row.pr_trust_origin,
  requireApprovalForForkPr: row.require_approval_for_fork_pr,
  requireApprovalForFirstTimeContributor:
    row.require_approval_for_first_time_contributor,
  forkExecutionApproved: row.fork_execution_approved,
  capMicroCents: row.cap_micro_cents,
  spentMicroCents: row.spent_micro_cents,
  reservedMicroCents: row.reserved_micro_cents,
  maxActiveExecutionMs: row.max_active_execution_ms,
  activeExecutionMs: row.active_execution_ms,
  maxChallengeRounds: row.max_challenge_rounds,
  challengeRoundsUsed: row.challenge_rounds_used,
  updatedAtMs: row.updated_at_ms,
})

const mapReservationRow = (row: ReservationRow): BudgetReservationRecord => {
  const optionalSettled = Match.value(row.settled_micro_cents).pipe(
    Match.when(null, () => ({})),
    Match.orElse((settledMicroCents) => ({ settledMicroCents })),
  )
  const optionalSettledAt = Match.value(row.settled_at_ms).pipe(
    Match.when(null, () => ({})),
    Match.orElse((settledAtMs) => ({ settledAtMs })),
  )
  return {
    reservationId: row.reservation_id,
    organizationId: row.organization_id,
    installationId: row.installation_id,
    changeRequestKey: row.change_request_key,
    attemptId: row.attempt_id,
    kind: row.kind,
    reservedMicroCents: row.reserved_micro_cents,
    ...optionalSettled,
    orgWindowStartMs: row.org_window_start_ms,
    installationWindowStartMs: row.installation_window_start_ms,
    status: row.status,
    createdAtMs: row.created_at_ms,
    ...optionalSettledAt,
  }
}

const mapArtifactRow = (row: ArtifactRow): ReportArtifactRef => ({
  artifactId: row.artifact_id,
  label: row.label,
  sha256: row.sha256,
  byteSize: row.byte_size,
  availability: row.availability,
  assuranceClass: row.assurance_class,
  producerAttribution: row.producer_attribution,
  expiresAtMs: row.expires_at_ms,
})

const decodeCheckSetRow = (row: DerivedCheckSetRow) =>
  Effect.gen(function* () {
    const bindings = yield* decodeBindingsJson(row.bindings_json)
    const optionalParent = Match.value(row.challenge_parent_digest).pipe(
      Match.when(null, () => ({})),
      Match.orElse((challengeParentDigest) => ({ challengeParentDigest })),
    )
    const optionalReason = Match.value(row.challenge_reason).pipe(
      Match.when(null, () => ({})),
      Match.orElse((challengeReason) => ({ challengeReason })),
    )
    const result: DerivedCheckSet = {
      checkSetId: row.check_set_id,
      digest: row.digest,
      requirementVersion: row.requirement_version,
      baseSha: row.base_sha,
      frozenIntentDigest: row.frozen_intent_digest,
      bindings,
      ...optionalParent,
      ...optionalReason,
    }
    return result
  })

const ensureParentChangeRequest = (input: {
  readonly sql: SqlClient.SqlClient
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly nowMs: number
}) =>
  Effect.gen(function* () {
    const parsed = parseChangeRequestKey(input.changeRequestKey)
    if (Option.isNone(parsed)) {
      return yield* StoragePersistenceError.make({
        operation: 'ensureParentChangeRequest',
        errorTag: 'InvalidChangeRequestKey',
      })
    }
    const parts = parsed.value
    yield* input.sql`
      INSERT INTO organizations (organization_id, created_at_ms)
      VALUES (${input.organizationId}, ${input.nowMs})
      ON CONFLICT (organization_id) DO NOTHING
    `
    yield* input.sql`
      INSERT INTO change_requests (
        organization_id,
        change_request_key,
        installation_id,
        repository_node_id,
        pull_request_number,
        decision_version,
        attempt_generation,
        updated_at_ms
      )
      VALUES (
        ${input.organizationId},
        ${input.changeRequestKey},
        ${parts.installationId},
        ${parts.repositoryNodeId},
        ${parts.pullRequestNumber},
        0,
        0,
        ${input.nowMs}
      )
      ON CONFLICT (organization_id, change_request_key) DO NOTHING
    `
    return undefined
  })

/**
 * Production PostgreSQL 17 implementation of `VerifierLedgerStore`:
 * - Executes exclusively inside transaction-scoped `SET LOCAL` RLS (`withTenantTransaction`).
 * - Enforces canonical ascending `scope_key` lock ordering (`'inst:<id>'` then `'org'`)
 *   across reserve and settle paths to eliminate AB-BA deadlocks.
 * - Uses overflow-safe subtraction predicates and window-epoch matching on rolling ledgers.
 * - Serializes report version allocation + fact projection under `change_requests FOR UPDATE`.
 *
 * @stability unstable
 */
export const VerifierLedgerStorePgLive = Layer.effect(
  VerifierLedgerStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const OrgCrRequest = Schema.Struct({
      organizationId: OrganizationId,
      changeRequestKey: ChangeRequestKey,
    })

    const lockChangeRequestRow = SqlSchema.findOneOption({
      Request: OrgCrRequest,
      Result: KeyOnlyRowSchema,
      execute: (req) => sql`
        SELECT change_request_key AS k
        FROM change_requests
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
        FOR UPDATE
      `,
    })

    const findBudgetByKey = SqlSchema.findOneOption({
      Request: OrgCrRequest,
      Result: BudgetRowSchema,
      execute: (req) => sql`
        SELECT
          organization_id,
          installation_id,
          change_request_key,
          pr_trust_origin,
          require_approval_for_fork_pr,
          require_approval_for_first_time_contributor,
          fork_execution_approved,
          cap_micro_cents,
          spent_micro_cents,
          reserved_micro_cents,
          max_active_execution_ms,
          active_execution_ms,
          max_challenge_rounds,
          challenge_rounds_used,
          updated_at_ms
        FROM change_request_budgets
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
      `,
    })

    const lockBudgetForUpdate = SqlSchema.findOneOption({
      Request: OrgCrRequest,
      Result: BudgetRowSchema,
      execute: (req) => sql`
        SELECT
          organization_id,
          installation_id,
          change_request_key,
          pr_trust_origin,
          require_approval_for_fork_pr,
          require_approval_for_first_time_contributor,
          fork_execution_approved,
          cap_micro_cents,
          spent_micro_cents,
          reserved_micro_cents,
          max_active_execution_ms,
          active_execution_ms,
          max_challenge_rounds,
          challenge_rounds_used,
          updated_at_ms
        FROM change_request_budgets
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
        FOR UPDATE
      `,
    })

    const approveForkBudgetQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        nowMs: Schema.Finite,
      }),
      Result: BudgetRowSchema,
      execute: (req) => sql`
        UPDATE change_request_budgets
        SET
          fork_execution_approved = TRUE,
          updated_at_ms = ${req.nowMs}
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
        RETURNING
          organization_id,
          installation_id,
          change_request_key,
          pr_trust_origin,
          require_approval_for_fork_pr,
          require_approval_for_first_time_contributor,
          fork_execution_approved,
          cap_micro_cents,
          spent_micro_cents,
          reserved_micro_cents,
          max_active_execution_ms,
          active_execution_ms,
          max_challenge_rounds,
          challenge_rounds_used,
          updated_at_ms
      `,
    })

    const reserveCrBudgetQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        costMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
        nowMs: Schema.Finite,
      }),
      Result: KeyOnlyRowSchema,
      execute: (req) => sql`
        UPDATE change_request_budgets
        SET
          reserved_micro_cents = reserved_micro_cents + ${req.costMicroCents},
          updated_at_ms = ${req.nowMs}
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND ${req.costMicroCents} <= cap_micro_cents - spent_micro_cents - reserved_micro_cents
        RETURNING change_request_key AS k
      `,
    })

    const reserveScopeBudgetQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        scopeKey: Schema.NonEmptyString,
        costMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
        nowMs: Schema.Finite,
      }),
      Result: WindowStartRowSchema,
      execute: (req) => sql`
        UPDATE org_budget_ledgers
        SET
          reserved_micro_cents = reserved_micro_cents + ${req.costMicroCents},
          updated_at_ms = ${req.nowMs}
        WHERE organization_id = ${req.organizationId}
          AND scope_key = ${req.scopeKey}
          AND ${req.costMicroCents} <= cap_micro_cents - spent_micro_cents - reserved_micro_cents
        RETURNING window_start_ms
      `,
    })

    const insertReservationQuery = SqlSchema.findOne({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        reservationId: BudgetReservationId,
        installationId: InstallationId,
        changeRequestKey: ChangeRequestKey,
        attemptId: AttemptId,
        kind: BudgetReservationKind,
        reservedMicroCents: Schema.Int.check(Schema.isGreaterThan(0)),
        orgWindowStartMs: Schema.Finite,
        installationWindowStartMs: Schema.Finite,
        nowMs: Schema.Finite,
      }),
      Result: ReservationRowSchema,
      execute: (req) => sql`
        INSERT INTO budget_reservations (
          organization_id,
          reservation_id,
          installation_id,
          change_request_key,
          attempt_id,
          kind,
          reserved_micro_cents,
          org_window_start_ms,
          installation_window_start_ms,
          status,
          created_at_ms
        )
        VALUES (
          ${req.organizationId},
          ${req.reservationId},
          ${req.installationId},
          ${req.changeRequestKey},
          ${req.attemptId},
          ${req.kind},
          ${req.reservedMicroCents},
          ${req.orgWindowStartMs},
          ${req.installationWindowStartMs},
          'reserved',
          ${req.nowMs}
        )
        RETURNING
          reservation_id,
          organization_id,
          installation_id,
          change_request_key,
          attempt_id,
          kind,
          reserved_micro_cents,
          settled_micro_cents,
          org_window_start_ms,
          installation_window_start_ms,
          status,
          created_at_ms,
          settled_at_ms
      `,
    })

    const lockReservationForUpdate = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        reservationId: BudgetReservationId,
      }),
      Result: ReservationRowSchema,
      execute: (req) => sql`
        SELECT
          reservation_id,
          organization_id,
          installation_id,
          change_request_key,
          attempt_id,
          kind,
          reserved_micro_cents,
          settled_micro_cents,
          org_window_start_ms,
          installation_window_start_ms,
          status,
          created_at_ms,
          settled_at_ms
        FROM budget_reservations
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND reservation_id = ${req.reservationId}
        FOR UPDATE
      `,
    })

    const updateSettledReservationQuery = SqlSchema.findOne({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        reservationId: BudgetReservationId,
        settledMicroCents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        status: BudgetReservationStatus,
        nowMs: Schema.Finite,
      }),
      Result: ReservationRowSchema,
      execute: (req) => sql`
        UPDATE budget_reservations
        SET
          settled_micro_cents = ${req.settledMicroCents},
          status = ${req.status},
          settled_at_ms = ${req.nowMs}
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND reservation_id = ${req.reservationId}
          AND status = 'reserved'
        RETURNING
          reservation_id,
          organization_id,
          installation_id,
          change_request_key,
          attempt_id,
          kind,
          reserved_micro_cents,
          settled_micro_cents,
          org_window_start_ms,
          installation_window_start_ms,
          status,
          created_at_ms,
          settled_at_ms
      `,
    })

    const incrementChallengeRoundQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        nowMs: Schema.Finite,
      }),
      Result: KeyOnlyRowSchema,
      execute: (req) => sql`
        UPDATE change_request_budgets
        SET
          challenge_rounds_used = challenge_rounds_used + 1,
          updated_at_ms = ${req.nowMs}
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND challenge_rounds_used < max_challenge_rounds
        RETURNING change_request_key AS k
      `,
    })

    const findCheckSetByDigestQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        digest: Sha256Hex,
      }),
      Result: DerivedCheckSetRowSchema,
      execute: (req) => sql`
        SELECT
          check_set_id,
          digest,
          requirement_version,
          base_sha,
          frozen_intent_digest,
          bindings_json,
          challenge_parent_digest,
          challenge_reason
        FROM derived_check_sets
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND digest = ${req.digest}
      `,
    })

    const listChallengesQuery = SqlSchema.findAll({
      Request: OrgCrRequest,
      Result: ChallengeRowSchema,
      execute: (req) => sql`
        SELECT
          challenge_id,
          prior_check_set_digest,
          prior_outcome,
          reason,
          regenerated_check_set_digest,
          challenged_by_user_id,
          challenged_at_ms
        FROM derived_check_challenges
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
        ORDER BY challenged_at_ms ASC, challenge_id ASC
      `,
    })

    const upsertArtifactQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        artifactId: ArtifactId,
        changeRequestKey: ChangeRequestKey,
        label: Schema.NonEmptyString,
        sha256: Sha256Hex,
        byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        availability: ArtifactAvailability,
        assuranceClass: AssuranceClass,
        producerAttribution: Schema.NonEmptyString,
        expiresAtMs: Schema.Finite,
        nowMs: Schema.Finite,
      }),
      Result: ArtifactRowSchema,
      execute: (req) => sql`
        INSERT INTO report_artifacts (
          organization_id,
          artifact_id,
          change_request_key,
          label,
          sha256,
          byte_size,
          availability,
          assurance_class,
          producer_attribution,
          expires_at_ms,
          updated_at_ms
        )
        VALUES (
          ${req.organizationId},
          ${req.artifactId},
          ${req.changeRequestKey},
          ${req.label},
          ${req.sha256},
          ${req.byteSize},
          ${req.availability},
          ${req.assuranceClass},
          ${req.producerAttribution},
          ${req.expiresAtMs},
          ${req.nowMs}
        )
        ON CONFLICT (organization_id, artifact_id) DO UPDATE SET
          availability = EXCLUDED.availability,
          expires_at_ms = EXCLUDED.expires_at_ms,
          updated_at_ms = EXCLUDED.updated_at_ms
        WHERE report_artifacts.change_request_key = EXCLUDED.change_request_key
        RETURNING
          artifact_id,
          change_request_key,
          label,
          sha256,
          byte_size,
          availability,
          assurance_class,
          producer_attribution,
          expires_at_ms
      `,
    })

    const markArtifactAvailabilityQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        artifactId: ArtifactId,
        availability: ArtifactAvailability,
        nowMs: Schema.Finite,
      }),
      Result: ArtifactRowSchema,
      execute: (req) => sql`
        UPDATE report_artifacts
        SET
          availability = ${req.availability},
          updated_at_ms = ${req.nowMs}
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND artifact_id = ${req.artifactId}
        RETURNING
          artifact_id,
          change_request_key,
          label,
          sha256,
          byte_size,
          availability,
          assurance_class,
          producer_attribution,
          expires_at_ms
      `,
    })

    const listArtifactsQuery = SqlSchema.findAll({
      Request: OrgCrRequest,
      Result: ArtifactRowSchema,
      execute: (req) => sql`
        SELECT
          artifact_id,
          change_request_key,
          label,
          sha256,
          byte_size,
          availability,
          assurance_class,
          producer_attribution,
          expires_at_ms
        FROM report_artifacts
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
        ORDER BY artifact_id ASC
      `,
    })

    const getLatestReportQuery = SqlSchema.findOneOption({
      Request: OrgCrRequest,
      Result: ReportRowSchema,
      execute: (req) => sql`
        SELECT snapshot_json
        FROM patch_reports
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
        ORDER BY report_version DESC
        LIMIT 1
      `,
    })

    const findReportVersionExistsQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        reportVersion: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
      Result: KeyOnlyRowSchema,
      execute: (req) => sql`
        SELECT report_id AS k
        FROM patch_reports
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND report_version = ${req.reportVersion}
      `,
    })

    const upsertForgePublicationQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        targetKind: ForgePublicationTargetKind,
        externalId: Schema.NonEmptyString,
        reportVersion: Schema.Int.check(Schema.isGreaterThan(0)),
        publishedAtMs: Schema.Finite,
      }),
      Result: PublicationRowSchema,
      execute: (req) => sql`
        INSERT INTO forge_publications (
          organization_id,
          change_request_key,
          target_kind,
          external_id,
          published_report_version,
          published_at_ms
        )
        VALUES (
          ${req.organizationId},
          ${req.changeRequestKey},
          ${req.targetKind},
          ${req.externalId},
          ${req.reportVersion},
          ${req.publishedAtMs}
        )
        ON CONFLICT (organization_id, change_request_key, target_kind) DO UPDATE SET
          external_id = EXCLUDED.external_id,
          published_report_version = EXCLUDED.published_report_version,
          published_at_ms = EXCLUDED.published_at_ms
        WHERE forge_publications.published_report_version < EXCLUDED.published_report_version
        RETURNING
          organization_id,
          change_request_key,
          target_kind,
          external_id,
          published_report_version,
          published_at_ms
      `,
    })

    const getPublishedVersionQuery = SqlSchema.findOneOption({
      Request: Schema.Struct({
        organizationId: OrganizationId,
        changeRequestKey: ChangeRequestKey,
        targetKind: ForgePublicationTargetKind,
      }),
      Result: VersionOnlyRowSchema,
      execute: (req) => sql`
        SELECT published_report_version
        FROM forge_publications
        WHERE organization_id = ${req.organizationId}
          AND change_request_key = ${req.changeRequestKey}
          AND target_kind = ${req.targetKind}
      `,
    })

    const reserveScopeLedgerAtomic = (input: {
      readonly organizationId: OrganizationId
      readonly scopeKey: string
      readonly initialCapMicroCents: number
      readonly rollingWindowMs: number
      readonly costMicroCents: number
      readonly nowMs: number
      readonly denialReason:
        | 'organization_cap_exceeded'
        | 'installation_cap_exceeded'
      readonly changeRequestKey: ChangeRequestKey
    }) =>
      Effect.gen(function* () {
        // Initialize cap once on INSERT; on subsequent reserves, roll expired windows
        // without allowing caller-supplied policy to mutate persisted org/installation caps.
        yield* sql`
          INSERT INTO org_budget_ledgers (
            organization_id,
            scope_key,
            window_start_ms,
            window_end_ms,
            cap_micro_cents,
            spent_micro_cents,
            reserved_micro_cents,
            updated_at_ms
          )
          VALUES (
            ${input.organizationId},
            ${input.scopeKey},
            ${input.nowMs},
            ${input.nowMs + input.rollingWindowMs},
            ${input.initialCapMicroCents},
            0,
            0,
            ${input.nowMs}
          )
          ON CONFLICT (organization_id, scope_key) DO UPDATE SET
            window_start_ms = CASE
              WHEN org_budget_ledgers.window_end_ms <= ${input.nowMs} THEN ${input.nowMs}
              ELSE org_budget_ledgers.window_start_ms
            END,
            window_end_ms = CASE
              WHEN org_budget_ledgers.window_end_ms <= ${input.nowMs} THEN ${input.nowMs + input.rollingWindowMs}
              ELSE org_budget_ledgers.window_end_ms
            END,
            spent_micro_cents = CASE
              WHEN org_budget_ledgers.window_end_ms <= ${input.nowMs} THEN 0
              ELSE org_budget_ledgers.spent_micro_cents
            END,
            reserved_micro_cents = CASE
              WHEN org_budget_ledgers.window_end_ms <= ${input.nowMs} THEN 0
              ELSE org_budget_ledgers.reserved_micro_cents
            END,
            updated_at_ms = ${input.nowMs}
        `

        const updated = yield* reserveScopeBudgetQuery({
          organizationId: input.organizationId,
          scopeKey: input.scopeKey,
          costMicroCents: input.costMicroCents,
          nowMs: input.nowMs,
        })

        if (Option.isNone(updated)) {
          return yield* BudgetDeniedError.make({
            reason: input.denialReason,
            changeRequestKey: input.changeRequestKey,
          })
        }
        return updated.value.window_start_ms
      })

    const insertReportRow = (input: {
      readonly organizationId: OrganizationId
      readonly report: PatchReportSnapshot
    }) =>
      Effect.gen(function* () {
        const snapshotJson = yield* encodeSnapshotJson(input.report)
        yield* sql`
          INSERT INTO patch_reports (
            organization_id,
            report_id,
            change_request_key,
            report_version,
            attempt_id,
            attempt_generation,
            head_sha,
            tarball_sha256,
            outcome,
            assurance_class,
            derived_check_set_digest,
            content_digest,
            snapshot_json,
            projected_at_ms
          )
          VALUES (
            ${input.organizationId},
            ${input.report.reportId},
            ${input.report.changeRequestKey},
            ${input.report.reportVersion},
            ${input.report.attemptId},
            ${input.report.attemptGeneration},
            ${input.report.headSha},
            ${input.report.tarballSha256},
            ${input.report.outcome},
            ${input.report.assuranceClass},
            ${input.report.derivedCheckSetDigest},
            ${input.report.contentDigest},
            ${snapshotJson},
            ${input.report.projectedAtMs}
          )
        `
        return input.report
      })

    const service: VerifierLedgerStoreShape = {
      initChangeRequestBudget: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            yield* ensureParentChangeRequest({
              sql,
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs: input.nowMs,
            })
            const defaultApproved = input.prTrustOrigin === 'same_repo_member'
            yield* sql`
              INSERT INTO change_request_budgets (
                organization_id,
                installation_id,
                change_request_key,
                pr_trust_origin,
                require_approval_for_fork_pr,
                require_approval_for_first_time_contributor,
                fork_execution_approved,
                cap_micro_cents,
                spent_micro_cents,
                reserved_micro_cents,
                max_active_execution_ms,
                active_execution_ms,
                max_challenge_rounds,
                challenge_rounds_used,
                updated_at_ms
              )
              VALUES (
                ${input.organizationId},
                ${input.installationId},
                ${input.changeRequestKey},
                ${input.prTrustOrigin},
                ${input.policy.requireApprovalForForkPr},
                ${input.policy.requireApprovalForFirstTimeContributor},
                ${defaultApproved},
                ${input.policy.changeRequestCapMicroCents},
                0,
                0,
                ${input.policy.maxActiveExecutionMs},
                0,
                ${input.policy.maxChallengeRounds},
                0,
                ${input.nowMs}
              )
              ON CONFLICT (organization_id, change_request_key) DO NOTHING
            `
            const found = yield* findBudgetByKey({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            if (Option.isNone(found)) {
              return yield* StoragePersistenceError.make({
                operation: 'initChangeRequestBudget',
                errorTag: 'MissingInsertedBudgetRow',
              })
            }
            return mapBudgetRow(found.value)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('initChangeRequestBudget'),
            SchemaError: toStorageError('initChangeRequestBudget'),
          }),
        ),

      approveForkExecution: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const updated = yield* approveForkBudgetQuery(input)
            if (Option.isNone(updated)) {
              return yield* BudgetDeniedError.make({
                reason: 'budget_not_initialized',
                changeRequestKey: input.changeRequestKey,
              })
            }
            return mapBudgetRow(updated.value)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('approveForkExecution'),
            SchemaError: toStorageError('approveForkExecution'),
          }),
        ),

      getChangeRequestBudget: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: findBudgetByKey(input).pipe(
            Effect.map(Option.map(mapBudgetRow)),
          ),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('getChangeRequestBudget'),
            SchemaError: toStorageError('getChangeRequestBudget'),
          }),
        ),

      reserveBudgetAtomic: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const locked = yield* lockBudgetForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            if (Option.isNone(locked)) {
              return yield* BudgetDeniedError.make({
                reason: 'budget_not_initialized',
                changeRequestKey: input.changeRequestKey,
              })
            }
            const budget = locked.value
            const gateDenial = Match.value({
              installMismatch: budget.installation_id !== input.installationId,
              unapprovedFork:
                budget.pr_trust_origin === 'external_fork' &&
                budget.require_approval_for_fork_pr &&
                !budget.fork_execution_approved,
              unapprovedFirstTime:
                budget.pr_trust_origin === 'first_time_contributor' &&
                budget.require_approval_for_first_time_contributor &&
                !budget.fork_execution_approved,
            }).pipe(
              Match.when(
                { installMismatch: true },
                () => 'installation_mismatch' as const,
              ),
              Match.when(
                { unapprovedFork: true },
                () => 'fork_pr_unapproved' as const,
              ),
              Match.when(
                { unapprovedFirstTime: true },
                () => 'first_time_contributor_unapproved' as const,
              ),
              Match.orElse(() => undefined),
            )
            if (gateDenial !== undefined) {
              return yield* BudgetDeniedError.make({
                reason: gateDenial,
                changeRequestKey: input.changeRequestKey,
              })
            }

            const crUpdated = yield* reserveCrBudgetQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              costMicroCents: input.worstCaseMicroCents,
              nowMs: input.nowMs,
            })
            if (Option.isNone(crUpdated)) {
              return yield* BudgetDeniedError.make({
                reason: 'change_request_cap_exceeded',
                changeRequestKey: input.changeRequestKey,
              })
            }

            // Canonical ascending scope_key lock order: 'inst:<id>' FIRST, 'org' SECOND
            // (matches settleBudgetAtomic to prevent AB-BA deadlocks).
            const installationWindowStartMs = yield* reserveScopeLedgerAtomic({
              organizationId: input.organizationId,
              scopeKey: `inst:${input.installationId}`,
              initialCapMicroCents:
                input.policy.installationRollingCapMicroCents,
              rollingWindowMs: input.policy.rollingWindowMs,
              costMicroCents: input.worstCaseMicroCents,
              nowMs: input.nowMs,
              denialReason: 'installation_cap_exceeded',
              changeRequestKey: input.changeRequestKey,
            })

            const orgWindowStartMs = yield* reserveScopeLedgerAtomic({
              organizationId: input.organizationId,
              scopeKey: 'org',
              initialCapMicroCents:
                input.policy.organizationRollingCapMicroCents,
              rollingWindowMs: input.policy.rollingWindowMs,
              costMicroCents: input.worstCaseMicroCents,
              nowMs: input.nowMs,
              denialReason: 'organization_cap_exceeded',
              changeRequestKey: input.changeRequestKey,
            })

            const inserted = yield* insertReservationQuery({
              organizationId: input.organizationId,
              reservationId: input.reservationId,
              installationId: input.installationId,
              changeRequestKey: input.changeRequestKey,
              attemptId: input.attemptId,
              kind: input.kind,
              reservedMicroCents: input.worstCaseMicroCents,
              orgWindowStartMs,
              installationWindowStartMs,
              nowMs: input.nowMs,
            })
            return mapReservationRow(inserted)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('reserveBudgetAtomic'),
            SchemaError: toStorageError('reserveBudgetAtomic'),
            NoSuchElementError: toStorageError('reserveBudgetAtomic'),
          }),
        ),

      settleBudgetAtomic: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const locked = yield* lockReservationForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              reservationId: input.reservationId,
            })
            if (Option.isNone(locked)) {
              return yield* BudgetDeniedError.make({
                reason: 'reservation_not_found',
                changeRequestKey: input.changeRequestKey,
              })
            }
            const existing = locked.value
            if (existing.status !== 'reserved') {
              return yield* BudgetDeniedError.make({
                reason: 'reservation_already_settled',
                changeRequestKey: existing.change_request_key,
              })
            }

            const settledAmount: number = Match.value(input.mode).pipe(
              Match.when(
                'completed',
                () =>
                  input.confirmedActualMicroCents ??
                  existing.reserved_micro_cents,
              ),
              Match.when('cancelled', () =>
                Match.value(input.confirmedActualMicroCents).pipe(
                  Match.when(undefined, () => existing.reserved_micro_cents),
                  Match.orElse((confirmed) => confirmed),
                ),
              ),
              Match.exhaustive,
            )
            const nextStatus: BudgetReservationRecord['status'] = Match.value(
              input.mode,
            ).pipe(
              Match.when('completed', () => 'settled' as const),
              Match.when('cancelled', () =>
                Match.value(input.confirmedActualMicroCents).pipe(
                  Match.when(
                    undefined,
                    () => 'cancelled_kept_reserve' as const,
                  ),
                  Match.orElse(() => 'cancelled_settled_confirmed' as const),
                ),
              ),
              Match.exhaustive,
            )

            const updatedRes = yield* updateSettledReservationQuery({
              organizationId: input.organizationId,
              changeRequestKey: existing.change_request_key,
              reservationId: input.reservationId,
              settledMicroCents: settledAmount,
              status: nextStatus,
              nowMs: input.nowMs,
            })

            yield* sql`
              UPDATE change_request_budgets
              SET
                reserved_micro_cents = GREATEST(0, reserved_micro_cents - ${existing.reserved_micro_cents}),
                spent_micro_cents = spent_micro_cents + ${settledAmount},
                updated_at_ms = ${input.nowMs}
              WHERE organization_id = ${input.organizationId}
                AND change_request_key = ${existing.change_request_key}
            `

            // Canonical ascending scope_key lock order: 'inst:<id>' FIRST, 'org' SECOND,
            // scoped to matching window_start_ms so late Window-1 settlements never corrupt
            // Window-2 active reservations.
            yield* sql`
              UPDATE org_budget_ledgers
              SET
                reserved_micro_cents = GREATEST(0, reserved_micro_cents - ${existing.reserved_micro_cents}),
                spent_micro_cents = spent_micro_cents + ${settledAmount},
                updated_at_ms = ${input.nowMs}
              WHERE organization_id = ${input.organizationId}
                AND scope_key = ${`inst:${existing.installation_id}`}
                AND window_start_ms = ${existing.installation_window_start_ms}
            `

            yield* sql`
              UPDATE org_budget_ledgers
              SET
                reserved_micro_cents = GREATEST(0, reserved_micro_cents - ${existing.reserved_micro_cents}),
                spent_micro_cents = spent_micro_cents + ${settledAmount},
                updated_at_ms = ${input.nowMs}
              WHERE organization_id = ${input.organizationId}
                AND scope_key = 'org'
                AND window_start_ms = ${existing.org_window_start_ms}
            `

            return mapReservationRow(updatedRes)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('settleBudgetAtomic'),
            SchemaError: toStorageError('settleBudgetAtomic'),
            NoSuchElementError: toStorageError('settleBudgetAtomic'),
          }),
        ),

      accumulateActiveExecutionTime: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const locked = yield* lockBudgetForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            if (Option.isNone(locked)) {
              return { status: 'not_initialized' as const }
            }
            const budget = locked.value
            const remaining =
              budget.max_active_execution_ms - budget.active_execution_ms
            if (input.deltaActiveMs > remaining) {
              // Persist clamped active time before returning exceeded so elapsed work is never dropped.
              yield* sql`
                UPDATE change_request_budgets
                SET
                  active_execution_ms = max_active_execution_ms,
                  updated_at_ms = ${input.nowMs}
                WHERE organization_id = ${input.organizationId}
                  AND change_request_key = ${input.changeRequestKey}
              `
              return { status: 'exceeded' as const }
            }
            const nextActive = budget.active_execution_ms + input.deltaActiveMs
            yield* sql`
              UPDATE change_request_budgets
              SET
                active_execution_ms = ${nextActive},
                updated_at_ms = ${input.nowMs}
              WHERE organization_id = ${input.organizationId}
                AND change_request_key = ${input.changeRequestKey}
            `
            return {
              status: 'ok' as const,
              result: {
                changeRequestKey: input.changeRequestKey,
                activeExecutionMs: nextActive,
                remainingActiveMs: budget.max_active_execution_ms - nextActive,
              },
            }
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('accumulateActiveExecutionTime'),
            SchemaError: toStorageError('accumulateActiveExecutionTime'),
          }),
          Effect.flatMap((outcome) =>
            Match.value(outcome).pipe(
              Match.when({ status: 'ok' }, ({ result }) =>
                Effect.succeed(result),
              ),
              Match.when({ status: 'not_initialized' }, () =>
                BudgetDeniedError.make({
                  reason: 'budget_not_initialized',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              Match.when({ status: 'exceeded' }, () =>
                BudgetDeniedError.make({
                  reason: 'active_time_exceeded',
                  changeRequestKey: input.changeRequestKey,
                }),
              ),
              Match.exhaustive,
            ),
          ),
        ),

      findDerivedCheckSetByDigest: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const found = yield* findCheckSetByDigestQuery(input)
            if (Option.isNone(found)) {
              return Option.none<DerivedCheckSet>()
            }
            const decoded = yield* decodeCheckSetRow(found.value)
            return Option.some(decoded)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('findDerivedCheckSetByDigest'),
            SchemaError: toStorageError('findDerivedCheckSetByDigest'),
          }),
        ),

      saveDerivedCheckSet: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            yield* ensureParentChangeRequest({
              sql,
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs: input.nowMs,
            })
            const bindingsJson = yield* encodeBindingsJson(
              input.checkSet.bindings,
            )
            yield* sql`
              INSERT INTO derived_check_sets (
                organization_id,
                check_set_id,
                change_request_key,
                digest,
                requirement_version,
                base_sha,
                frozen_intent_digest,
                bindings_json,
                challenge_parent_digest,
                challenge_reason,
                created_at_ms
              )
              VALUES (
                ${input.organizationId},
                ${input.checkSet.checkSetId},
                ${input.changeRequestKey},
                ${input.checkSet.digest},
                ${input.checkSet.requirementVersion},
                ${input.checkSet.baseSha},
                ${input.checkSet.frozenIntentDigest},
                ${bindingsJson},
                ${input.checkSet.challengeParentDigest ?? null},
                ${input.checkSet.challengeReason ?? null},
                ${input.nowMs}
              )
              ON CONFLICT (organization_id, change_request_key, digest) DO NOTHING
            `
            const found = yield* findCheckSetByDigestQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              digest: input.checkSet.digest,
            })
            if (Option.isNone(found)) {
              return yield* StoragePersistenceError.make({
                operation: 'saveDerivedCheckSet',
                errorTag: 'MissingSavedCheckSet',
              })
            }
            return yield* decodeCheckSetRow(found.value)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('saveDerivedCheckSet'),
            SchemaError: toStorageError('saveDerivedCheckSet'),
          }),
        ),

      recordChallengeLineage: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const lockedBudget = yield* lockBudgetForUpdate({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            if (Option.isNone(lockedBudget)) {
              return yield* BudgetDeniedError.make({
                reason: 'budget_not_initialized',
                changeRequestKey: input.changeRequestKey,
              })
            }
            const updatedRound = yield* incrementChallengeRoundQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs: input.nowMs,
            })
            if (Option.isNone(updatedRound)) {
              return yield* BudgetDeniedError.make({
                reason: 'challenge_round_cap_exceeded',
                changeRequestKey: input.changeRequestKey,
              })
            }
            yield* sql`
              INSERT INTO derived_check_challenges (
                organization_id,
                challenge_id,
                change_request_key,
                prior_check_set_digest,
                prior_outcome,
                reason,
                regenerated_check_set_digest,
                challenged_by_user_id,
                challenged_at_ms
              )
              VALUES (
                ${input.organizationId},
                ${input.entry.challengeId},
                ${input.changeRequestKey},
                ${input.entry.priorCheckSetDigest},
                ${input.entry.priorOutcome},
                ${input.entry.reason},
                ${input.entry.regeneratedCheckSetDigest},
                ${input.entry.challengedByUserId},
                ${input.entry.challengedAtMs}
              )
            `
            return input.entry
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('recordChallengeLineage'),
            SchemaError: toStorageError('recordChallengeLineage'),
          }),
        ),

      listChallengeLineage: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: listChallengesQuery(input).pipe(
            Effect.map((rows) =>
              Arr.map(rows, (row): ChallengeLineageEntry => ({
                challengeId: row.challenge_id,
                priorCheckSetDigest: row.prior_check_set_digest,
                priorOutcome: row.prior_outcome,
                reason: row.reason,
                regeneratedCheckSetDigest: row.regenerated_check_set_digest,
                challengedByUserId: row.challenged_by_user_id,
                challengedAtMs: row.challenged_at_ms,
              })),
            ),
          ),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('listChallengeLineage'),
            SchemaError: toStorageError('listChallengeLineage'),
          }),
        ),

      upsertReportArtifact: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            yield* ensureParentChangeRequest({
              sql,
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs: input.nowMs,
            })
            const saved = yield* upsertArtifactQuery({
              organizationId: input.organizationId,
              artifactId: input.artifact.artifactId,
              changeRequestKey: input.changeRequestKey,
              label: input.artifact.label,
              sha256: input.artifact.sha256,
              byteSize: input.artifact.byteSize,
              availability: input.artifact.availability,
              assuranceClass: input.artifact.assuranceClass,
              producerAttribution: input.artifact.producerAttribution,
              expiresAtMs: input.artifact.expiresAtMs,
              nowMs: input.nowMs,
            })
            if (Option.isNone(saved)) {
              return yield* StoragePersistenceError.make({
                operation: 'upsertReportArtifact',
                errorTag: 'ArtifactChangeRequestConflict',
              })
            }
            return mapArtifactRow(saved.value)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('upsertReportArtifact'),
            SchemaError: toStorageError('upsertReportArtifact'),
          }),
        ),

      listReportArtifacts: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: listArtifactsQuery(input).pipe(
            Effect.map((rows) => Arr.map(rows, mapArtifactRow)),
          ),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('listReportArtifacts'),
            SchemaError: toStorageError('listReportArtifacts'),
          }),
        ),

      projectPatchReportAtomic: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            yield* ensureParentChangeRequest({
              sql,
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              nowMs: input.projectedAtMs,
            })
            // Serialize version allocation and consistent snapshot reads under change_requests row lock.
            yield* lockChangeRequestRow({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            const prevRow = yield* getLatestReportQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            const nextVersion = yield* Option.match(prevRow, {
              onNone: () => Effect.succeed(1),
              onSome: (row) =>
                decodeSnapshotJson(row.snapshot_json).pipe(
                  Effect.map((prev) => prev.reportVersion + 1),
                ),
            })
            const challengeRows = yield* listChallengesQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            const artifactRows = yield* listArtifactsQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            const budgetRow = yield* findBudgetByKey({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })

            const snapshot = yield* projectPatchReportPure({
              reportId: input.reportId,
              reportVersion: nextVersion,
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              attemptId: input.attemptId,
              attemptGeneration: input.attemptGeneration,
              headSha: input.headSha,
              tarballSha256: input.tarballSha256,
              judged: input.judged,
              waivedRequirementsCount: input.waivedRequirementsCount,
              derivedCheckSetDigest: input.derivedCheckSetDigest,
              informationFlow: input.informationFlow,
              challengeLineage: Arr.map(
                challengeRows,
                (row): ChallengeLineageEntry => ({
                  challengeId: row.challenge_id,
                  priorCheckSetDigest: row.prior_check_set_digest,
                  priorOutcome: row.prior_outcome,
                  reason: row.reason,
                  regeneratedCheckSetDigest: row.regenerated_check_set_digest,
                  challengedByUserId: row.challenged_by_user_id,
                  challengedAtMs: row.challenged_at_ms,
                }),
              ),
              artifacts: Arr.map(artifactRows, mapArtifactRow),
              untrustedTitle: input.untrustedTitle,
              untrustedSummary: input.untrustedSummary,
              budgetSpentMicroCents: Option.match(budgetRow, {
                onNone: () => 0,
                onSome: (row) => row.spent_micro_cents,
              }),
              activeExecutionMs: Option.match(budgetRow, {
                onNone: () => 0,
                onSome: (row) => row.active_execution_ms,
              }),
              projectedAtMs: input.projectedAtMs,
            })

            return yield* insertReportRow({
              organizationId: input.organizationId,
              report: snapshot,
            })
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('projectPatchReportAtomic'),
            SchemaError: toStorageError('projectPatchReportAtomic'),
          }),
        ),

      expireArtifactAndReprojectAtomic: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const lockedCr = yield* lockChangeRequestRow({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            if (Option.isNone(lockedCr)) {
              return Option.none<PatchReportSnapshot>()
            }
            const updatedArtifact = yield* markArtifactAvailabilityQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              artifactId: input.artifactId,
              availability: input.availability,
              nowMs: input.nowMs,
            })
            if (Option.isNone(updatedArtifact)) {
              return Option.none<PatchReportSnapshot>()
            }
            const prevRow = yield* getLatestReportQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            if (Option.isNone(prevRow)) {
              return Option.none<PatchReportSnapshot>()
            }
            const prev = yield* decodeSnapshotJson(prevRow.value.snapshot_json)
            const refreshedRows = yield* listArtifactsQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
            })
            const nextWithoutDigest: Omit<
              PatchReportSnapshot,
              'contentDigest'
            > = {
              ...prev,
              reportId: input.nextReportId,
              reportVersion: prev.reportVersion + 1,
              artifacts: Arr.map(refreshedRows, mapArtifactRow),
              projectedAtMs: input.nowMs,
            }
            const nextReport: PatchReportSnapshot = {
              ...nextWithoutDigest,
              contentDigest: computePatchReportContentDigest(nextWithoutDigest),
            }
            const saved = yield* insertReportRow({
              organizationId: input.organizationId,
              report: nextReport,
            })
            return Option.some(saved)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('expireArtifactAndReprojectAtomic'),
            SchemaError: toStorageError('expireArtifactAndReprojectAtomic'),
          }),
        ),

      getLatestPatchReport: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const found = yield* getLatestReportQuery(input)
            if (Option.isNone(found)) {
              return Option.none<PatchReportSnapshot>()
            }
            const decoded = yield* decodeSnapshotJson(found.value.snapshot_json)
            return Option.some(decoded)
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('getLatestPatchReport'),
            SchemaError: toStorageError('getLatestPatchReport'),
          }),
        ),

      recordForgePublicationFenced: (input) =>
        withTenantTransaction({
          sql,
          organizationId: input.organizationId,
          effect: Effect.gen(function* () {
            const exists = yield* findReportVersionExistsQuery({
              organizationId: input.organizationId,
              changeRequestKey: input.changeRequestKey,
              reportVersion: input.reportVersion,
            })
            if (Option.isNone(exists)) {
              return yield* StoragePersistenceError.make({
                operation: 'recordForgePublicationFenced',
                errorTag: 'ReportVersionNotFound',
              })
            }
            const published = yield* upsertForgePublicationQuery(input)
            if (Option.isNone(published)) {
              const current = yield* getPublishedVersionQuery({
                organizationId: input.organizationId,
                changeRequestKey: input.changeRequestKey,
                targetKind: input.targetKind,
              })
              const publishedVersion = Option.match(current, {
                onNone: () => input.reportVersion,
                onSome: (row) => row.published_report_version,
              })
              return yield* ReportPublicationFenceError.make({
                changeRequestKey: input.changeRequestKey,
                attemptedVersion: input.reportVersion,
                publishedVersion,
              })
            }
            const row = published.value
            const record: ForgePublicationRecord = {
              organizationId: row.organization_id,
              changeRequestKey: row.change_request_key,
              targetKind: row.target_kind,
              externalId: row.external_id,
              publishedReportVersion: row.published_report_version,
              publishedAtMs: row.published_at_ms,
            }
            return record
          }),
        }).pipe(
          Effect.catchTags({
            SqlError: toStorageError('recordForgePublicationFenced'),
            SchemaError: toStorageError('recordForgePublicationFenced'),
          }),
        ),
    }

    return service
  }),
)
