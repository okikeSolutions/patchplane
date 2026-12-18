import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type { SandboxSecurityError } from '@patchplane/domain/errors'
import type {
  AttemptId,
  ChangeRequestKey,
  OrganizationId,
  SandboxId,
} from '@patchplane/domain/ids'
import type {
  SandboxEgressPolicy,
  SandboxExecResult,
  SandboxOwnerLabels,
  SandboxRawState,
  SandboxRecord,
  SandboxRole,
} from '@patchplane/domain/sandbox'

export interface CreateIsolatedSandboxInput {
  readonly organizationId: OrganizationId
  readonly changeRequestKey: ChangeRequestKey
  readonly attemptId: AttemptId
  readonly role: SandboxRole
  readonly ttlSeconds: number
  readonly egressPolicy: SandboxEgressPolicy
  readonly env: Readonly<Record<string, string>>
  readonly labels: SandboxOwnerLabels
}

export interface SandboxExecInput {
  readonly sandboxId: SandboxId
  readonly command: readonly [string, ...Array<string>]
  readonly cwd?: string
  readonly timeoutMs: number
}

export interface SandboxWriteFilesInput {
  readonly sandboxId: SandboxId
  readonly files: ReadonlyArray<{
    readonly path: string
    readonly content: Uint8Array
  }>
}

export interface SandboxListedItem {
  readonly sandboxId: SandboxId
  readonly provider: string
  readonly rawState: SandboxRawState
  readonly labels: Readonly<Record<string, string>>
}

/**
 * Vendor-agnostic hostile-execution sandbox boundary (ADR 0011 §6 / S-08).
 *
 * Wraps per-provider Alchemy `CreateSandbox` bindings (`@alchemy.run/daytona`,
 * `@alchemy.run/e2b`, `@alchemy.run/modal`, etc.) in `packages/plugins`.
 * NEVER exposes create-or-resume (`AI.Sandboxes`) semantics.
 */
export interface SandboxProviderPortShape {
  readonly providerName: string

  /**
   * Provisions a fresh isolated sandbox forcing `public: false`, hard `ttl`,
   * `autoDeleteInterval: 0`, explicit fail-closed egress, and owner labels.
   */
  readonly createIsolatedSandbox: (
    input: CreateIsolatedSandboxInput,
  ) => Effect.Effect<SandboxRecord, SandboxSecurityError>

  /** Executes a command inside the isolated sandbox with strict timeout. */
  readonly exec: (
    input: SandboxExecInput,
  ) => Effect.Effect<SandboxExecResult, SandboxSecurityError>

  /** Writes verified files/tarball contents into the sandbox workspace. */
  readonly writeFiles: (
    input: SandboxWriteFilesInput,
  ) => Effect.Effect<void, SandboxSecurityError>

  /**
   * Reads raw provider lifecycle state without collapsing `'destroying'` into
   * deleted/undefined (ADR 0011 §6).
   */
  readonly readRawState: (
    sandboxId: SandboxId,
  ) => Effect.Effect<SandboxRawState, SandboxSecurityError>

  /**
   * Requests sandbox deletion and confirms against raw provider state
   * (`'destroyed'` or `'not_found'`). Fails with `deletion_unconfirmed` if
   * state remains `'destroying'` or ambiguous.
   */
  readonly deleteAndConfirmRawState: (
    sandboxId: SandboxId,
  ) => Effect.Effect<
    { readonly confirmedState: 'destroyed' | 'not_found' },
    SandboxSecurityError
  >

  /**
   * Lists sandboxes strictly by Patchplane owner labels with NO snapshot filter
   * so snapshot rotations never hide leaked sandboxes (ADR 0011 §6 / S-08).
   */
  readonly listByOwnerLabelsWithoutSnapshotFilter: (input: {
    readonly organizationId: OrganizationId
  }) => Effect.Effect<ReadonlyArray<SandboxListedItem>, SandboxSecurityError>
}

export class SandboxProviderPort extends Context.Service<
  SandboxProviderPort,
  SandboxProviderPortShape
>()('@patchplane/core/ports/SandboxProviderPort') {}
