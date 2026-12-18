import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type {
  ArchiveSecurityViolationError,
  ExtensionResolutionError,
} from '@patchplane/domain/errors'
import type {
  CommitSha,
  InstallationId,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import type {
  ArchiveEntryMetadata,
  ArchivePolicyLimits,
  ExtensionManifestRef,
  TrustedSourceTree,
} from '@patchplane/domain/verifier'

export class SourceFetchError extends Schema.TaggedError<
  SourceFetchError,
  { readonly brand: unique symbol }
>()('SourceFetchError', {
  operation: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
}) {}

export interface FetchTrustedTreeInput {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly pullRequestNumber: PullRequestNumber
  readonly commitSha: CommitSha
  readonly limits?: ArchivePolicyLimits
}

export interface FetchTrustedExtensionsInput {
  readonly organizationId: OrganizationId
  readonly installationId: InstallationId
  readonly repositoryNodeId: RepositoryNodeId
  readonly defaultBranchSha: CommitSha
  readonly mergeBaseSha: CommitSha
  readonly extensionPath: string
}

export interface TrustedExtensionFetchResult {
  readonly defaultBranchManifest?: ExtensionManifestRef
  readonly mergeBaseManifest?: ExtensionManifestRef
}

export interface SourceFetchPortShape {
  /**
   * Stream-fetches an immutable commit tarball outside any hostile sandbox
   * (GitHub tarball-by-SHA REST API on Cloudflare Workers or dedicated
   * non-executing git fetcher on self-hosted), validates every entry against
   * archive security limits, and returns `(commitSha, tarballSha256)` with
   * zero forge tokens ever entering a sandbox (ADR 0012 §1.2).
   */
  readonly fetchTrustedSourceTree: (
    input: FetchTrustedTreeInput,
  ) => Effect.Effect<
    {
      readonly tree: TrustedSourceTree
      readonly entries: ReadonlyArray<ArchiveEntryMetadata>
    },
    SourceFetchError | ArchiveSecurityViolationError
  >

  /**
   * Fetches repo-versioned `.patchplane/*` extension definitions strictly from
   * the default branch and merge-base — never from the PR head SHA (ADR 0012 §1.1).
   */
  readonly fetchTrustedExtensionCandidates: (
    input: FetchTrustedExtensionsInput,
  ) => Effect.Effect<
    TrustedExtensionFetchResult,
    SourceFetchError | ExtensionResolutionError
  >
}

export class SourceFetchPort extends Context.Service<
  SourceFetchPort,
  SourceFetchPortShape
>()('@patchplane/core/ports/SourceFetchPort') {}
