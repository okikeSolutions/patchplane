import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import type {
  ActiveTimeAccumulationResult,
  BudgetPolicy,
  BudgetReservationKind,
  BudgetReservationRecord,
  ChangeRequestBudgetState,
  PrTrustOrigin,
} from '@patchplane/domain/budget'
import type {
  BudgetDeniedError,
  DomainValidationError,
  ReportPublicationFenceError,
  StoragePersistenceError,
} from '@patchplane/domain/errors'
import type {
  ArtifactId,
  AttemptId,
  BudgetReservationId,
  ChangeRequestKey,
  CommitSha,
  InstallationId,
  OrganizationId,
  PatchReportId,
  Sha256Hex,
} from '@patchplane/domain/ids'
import type {
  ArtifactAvailability,
  ForgePublicationRecord,
  ForgePublicationTargetKind,
  PatchReportSnapshot,
  ReportArtifactRef,
} from '@patchplane/domain/report'
import type {
  ChallengeLineageEntry,
  DerivedCheckSet,
  InformationFlowManifest,
  JudgedVerificationResult,
} from '@patchplane/domain/verifier'

export interface InitChangeRequestBudgetInput {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly changeRequestKey: ChangeRequestKey
  readonly prTrustOrigin: PrTrustOrigin
  readonly policy: BudgetPolicy
  readonly nowMs: number
}

export interface ReserveBudgetInput {
  readonly reservationId: BudgetReservationId
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly kind: BudgetReservationKind
  readonly worstCaseMicroCents: number
  readonly policy: BudgetPolicy
  readonly nowMs: number
}

export interface SettleBudgetInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly reservationId: BudgetReservationId
  readonly mode: 'completed' | 'cancelled'
  readonly confirmedActualMicroCents?: number
  readonly nowMs: number
}

export interface AccumulateActiveTimeInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly deltaActiveMs: number
  readonly nowMs: number
}

export interface SaveDerivedCheckSetInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly checkSet: DerivedCheckSet
  readonly nowMs: number
}

export interface RecordChallengeLineageInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly entry: ChallengeLineageEntry
  readonly nowMs: number
}

export interface ProjectPatchReportAtomicInput {
  readonly reportId: PatchReportId
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly attemptGeneration: number
  readonly headSha: CommitSha
  readonly tarballSha256: Sha256Hex
  readonly judged: JudgedVerificationResult
  readonly waivedRequirementsCount: number
  readonly derivedCheckSetDigest: Sha256Hex
  readonly informationFlow: InformationFlowManifest
  readonly untrustedTitle: string
  readonly untrustedSummary: string
  readonly projectedAtMs: number
}

export interface ExpireArtifactAndReprojectInput {
  readonly nextReportId: PatchReportId
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly artifactId: ArtifactId
  readonly availability: ArtifactAvailability
  readonly nowMs: number
}

export interface RecordForgePublicationInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly targetKind: ForgePublicationTargetKind
  readonly externalId: string
  readonly reportVersion: number
  readonly publishedAtMs: number
}

export interface VerifierLedgerStoreShape {
  readonly initChangeRequestBudget: (
    input: InitChangeRequestBudgetInput,
  ) => Effect.Effect<
    ChangeRequestBudgetState,
    BudgetDeniedError | StoragePersistenceError
  >

  readonly approveForkExecution: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly nowMs: number
  }) => Effect.Effect<
    ChangeRequestBudgetState,
    BudgetDeniedError | StoragePersistenceError
  >

  readonly getChangeRequestBudget: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
  }) => Effect.Effect<
    Option.Option<ChangeRequestBudgetState>,
    StoragePersistenceError
  >

  readonly reserveBudgetAtomic: (
    input: ReserveBudgetInput,
  ) => Effect.Effect<
    BudgetReservationRecord,
    BudgetDeniedError | StoragePersistenceError
  >

  readonly settleBudgetAtomic: (
    input: SettleBudgetInput,
  ) => Effect.Effect<
    BudgetReservationRecord,
    BudgetDeniedError | StoragePersistenceError
  >

  readonly accumulateActiveExecutionTime: (
    input: AccumulateActiveTimeInput,
  ) => Effect.Effect<
    ActiveTimeAccumulationResult,
    BudgetDeniedError | StoragePersistenceError
  >

  readonly findDerivedCheckSetByDigest: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly digest: Sha256Hex
  }) => Effect.Effect<Option.Option<DerivedCheckSet>, StoragePersistenceError>

  readonly saveDerivedCheckSet: (
    input: SaveDerivedCheckSetInput,
  ) => Effect.Effect<DerivedCheckSet, StoragePersistenceError>

  readonly recordChallengeLineage: (
    input: RecordChallengeLineageInput,
  ) => Effect.Effect<
    ChallengeLineageEntry,
    BudgetDeniedError | StoragePersistenceError
  >

  readonly listChallengeLineage: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
  }) => Effect.Effect<
    ReadonlyArray<ChallengeLineageEntry>,
    StoragePersistenceError
  >

  readonly upsertReportArtifact: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
    readonly artifact: ReportArtifactRef
    readonly nowMs: number
  }) => Effect.Effect<ReportArtifactRef, StoragePersistenceError>

  readonly listReportArtifacts: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
  }) => Effect.Effect<ReadonlyArray<ReportArtifactRef>, StoragePersistenceError>

  readonly projectPatchReportAtomic: (
    input: ProjectPatchReportAtomicInput,
  ) => Effect.Effect<
    PatchReportSnapshot,
    DomainValidationError | StoragePersistenceError
  >

  readonly expireArtifactAndReprojectAtomic: (
    input: ExpireArtifactAndReprojectInput,
  ) => Effect.Effect<
    Option.Option<PatchReportSnapshot>,
    StoragePersistenceError
  >

  readonly getLatestPatchReport: (input: {
    readonly organizationId: OrganizationId
    readonly changeRequestKey: ChangeRequestKey
  }) => Effect.Effect<
    Option.Option<PatchReportSnapshot>,
    StoragePersistenceError
  >

  readonly recordForgePublicationFenced: (
    input: RecordForgePublicationInput,
  ) => Effect.Effect<
    ForgePublicationRecord,
    ReportPublicationFenceError | StoragePersistenceError
  >
}

export class VerifierLedgerStore extends Context.Service<
  VerifierLedgerStore,
  VerifierLedgerStoreShape
>()('@patchplane/core/ports/VerifierLedgerStore') {}
