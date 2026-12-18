import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Str from 'effect/String'
import {
  ArchiveSecurityViolationError,
  ExtensionResolutionError,
} from '@patchplane/domain/errors'
import type { CommitSha, Sha256Hex } from '@patchplane/domain/ids'
import {
  type ArchiveEntryMetadata,
  type ArchivePolicyLimits,
  DEFAULT_ARCHIVE_POLICY_LIMITS,
  type ExtensionManifestRef,
  type TrustedSourceTree,
} from '@patchplane/domain/verifier'
import { withObservedSpan } from '@patchplane/observability/Observability'

const normalizeSlashPath = (rawPath: string): string =>
  Str.replace(/\\/g, '/')(rawPath)

const containsNulOrControlChar = (rawPath: string): boolean =>
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F]/.test(rawPath)

const isAbsoluteOrDrivePath = (normalizedPath: string): boolean =>
  Str.startsWith('/')(normalizedPath) || /^[A-Za-z]:/.test(normalizedPath)

const containsTraversalSegment = (normalizedPath: string): boolean => {
  const segments = Str.split('/')(normalizedPath)
  for (const segment of segments) {
    if (segment === '..') {
      return true
    }
  }
  return false
}

const containsGitDirectorySegment = (normalizedPath: string): boolean => {
  const segments = Str.split('/')(normalizedPath)
  for (const segment of segments) {
    if (Str.toLowerCase(segment) === '.git') {
      return true
    }
  }
  return false
}

/**
 * Validates that a candidate archive or adapted check path is a clean relative
 * path free of NUL/control bytes, absolute/drive prefixes, `..` traversal, and
 * case-insensitive `.git` metadata segments (ADR 0012 §1.2).
 */
export const validateSafeRelativePath = (
  rawPath: string,
): Effect.Effect<string, ArchiveSecurityViolationError> =>
  Effect.gen(function* () {
    if (rawPath.length === 0 || containsNulOrControlChar(rawPath)) {
      const optionalEntryPath = Match.value(rawPath.length > 0).pipe(
        Match.when(true, () => ({ entryPath: rawPath })),
        Match.when(false, () => ({})),
        Match.exhaustive,
      )
      return yield* ArchiveSecurityViolationError.make({
        reason: 'nul_or_control_char_forbidden',
        ...optionalEntryPath,
      })
    }
    const normalized = normalizeSlashPath(rawPath)
    const pathViolation = Match.value(normalized).pipe(
      Match.when(
        isAbsoluteOrDrivePath,
        () => 'absolute_path_forbidden' as const,
      ),
      Match.when(
        containsTraversalSegment,
        () => 'path_traversal_forbidden' as const,
      ),
      Match.when(
        containsGitDirectorySegment,
        () => 'git_directory_forbidden' as const,
      ),
      Match.orElse(() => undefined),
    )
    if (pathViolation !== undefined) {
      return yield* ArchiveSecurityViolationError.make({
        reason: pathViolation,
        entryPath: rawPath,
      })
    }
    return normalized
  })

/**
 * Enforces ADR 0012 §1.2 archive security invariants:
 * - rejects ALL symlinks, hardlinks, FIFOs, and device entries
 * - rejects NUL/control bytes, absolute/drive paths, `..` traversals, and
 *   case-insensitive `.git` metadata directories
 * - enforces strict entry-count (files + directories, blocking inode bombs)
 *   and safe-integer total-byte caps
 * - binds candidate identity to both `commitSha` and `tarballSha256`
 */
export const validateTrustedArchiveEntries = (input: {
  readonly commitSha: CommitSha
  readonly tarballSha256: Sha256Hex
  readonly entries: ReadonlyArray<ArchiveEntryMetadata>
  readonly limits?: ArchivePolicyLimits
}): Effect.Effect<TrustedSourceTree, ArchiveSecurityViolationError> =>
  Effect.gen(function* () {
    const limits = Match.value(input.limits).pipe(
      Match.when(undefined, () => DEFAULT_ARCHIVE_POLICY_LIMITS),
      Match.orElse((custom) => custom),
    )

    let totalEntries = 0
    let fileCount = 0
    let totalBytes = 0

    for (const entry of input.entries) {
      const entryKindViolation = Match.value(entry.kind).pipe(
        Match.when('symlink', () => 'symlink_forbidden' as const),
        Match.when('hardlink', () => 'hardlink_forbidden' as const),
        Match.whenOr(
          'fifo',
          'character_device',
          'block_device',
          () => 'special_file_forbidden' as const,
        ),
        Match.whenOr('file', 'directory', () => undefined),
        Match.exhaustive,
      )
      if (entryKindViolation !== undefined) {
        return yield* ArchiveSecurityViolationError.make({
          reason: entryKindViolation,
          entryPath: entry.path,
        })
      }

      yield* validateSafeRelativePath(entry.path)

      if (
        !Number.isSafeInteger(entry.byteSize) ||
        entry.byteSize < 0 ||
        (entry.kind === 'directory' && entry.byteSize !== 0)
      ) {
        return yield* ArchiveSecurityViolationError.make({
          reason: 'invalid_entry_size',
          entryPath: entry.path,
        })
      }

      totalEntries += 1
      if (totalEntries > limits.maxFiles) {
        return yield* ArchiveSecurityViolationError.make({
          reason: 'file_count_exceeded',
          entryPath: entry.path,
        })
      }

      if (entry.kind === 'file') {
        fileCount += 1
        if (entry.byteSize > limits.maxTotalBytes - totalBytes) {
          return yield* ArchiveSecurityViolationError.make({
            reason: 'total_bytes_exceeded',
            entryPath: entry.path,
          })
        }
        totalBytes += entry.byteSize
      }
    }

    return {
      commitSha: input.commitSha,
      tarballSha256: input.tarballSha256,
      fileCount,
      totalBytes,
      hasGitDirectory: false as const,
      prNarrativeExcluded: true as const,
    }
  }).pipe(
    withObservedSpan('ArchiveAndExtensionGuard.validateTrustedArchiveEntries'),
  )

export interface ResolveExtensionPinInput {
  readonly extensionPath: string
  readonly defaultBranchManifest?: ExtensionManifestRef
  /**
   * True when the extension existed on merge-base but was explicitly deleted
   * on the default branch — prevents resurrecting revoked checks from merge-base.
   */
  readonly defaultBranchRevoked?: boolean
  readonly mergeBaseManifest?: ExtensionManifestRef
  readonly approvedExtensionManifest?: ExtensionManifestRef
  readonly expectedPinnedSha?: CommitSha
  readonly prHeadModifiedExtension: boolean
  readonly prHeadModificationApprovedViaWebAuthn: boolean
}

export interface ResolvedExtensionPin {
  readonly activeManifest: ExtensionManifestRef
}

const validateExtensionManifestMeta = (input: {
  readonly manifest: ExtensionManifestRef
  readonly expectedPath: string
  readonly expectedOrigin: ExtensionManifestRef['sourceOrigin']
}): Effect.Effect<ExtensionManifestRef, ExtensionResolutionError> =>
  Effect.gen(function* () {
    if (
      input.manifest.sourceOrigin !== input.expectedOrigin ||
      normalizeSlashPath(input.manifest.extensionPath) !== input.expectedPath
    ) {
      return yield* ExtensionResolutionError.make({
        reason: 'extension_origin_mismatch',
        extensionPath: input.manifest.extensionPath,
      })
    }
    return input.manifest
  })

/**
 * Enforces ADR 0012 §1.1 default-branch extension pinning (`pull_request_target` protection):
 * - Constrains `extensionPath` to a traversal-free `.patchplane/*` path.
 * - PR-head modifications to `.patchplane/*` are NEVER active without explicit
 *   `extension_activation` WebAuthn step-up (`pr_head_extension_forbidden`), and
 *   when approved require an explicit `approved_version` manifest.
 * - `default_branch` ALWAYS wins over `merge_base`; explicit default-branch
 *   deletion (`defaultBranchRevoked: true`) refuses falling back to `merge_base`
 *   so revoking a check takes effect immediately.
 * - Optional `expectedPinnedSha` is verified strictly against the selected SHA.
 */
export const resolveTrustedExtensionPin = (
  input: ResolveExtensionPinInput,
): Effect.Effect<ResolvedExtensionPin, ExtensionResolutionError> =>
  Effect.gen(function* () {
    const normalizedPath = yield* validateSafeRelativePath(
      input.extensionPath,
    ).pipe(
      Effect.mapError(() => {
        const optionalExtPath = Match.value(
          input.extensionPath.length > 0,
        ).pipe(
          Match.when(true, () => ({ extensionPath: input.extensionPath })),
          Match.when(false, () => ({})),
          Match.exhaustive,
        )
        return ExtensionResolutionError.make({
          reason: 'invalid_extension_path',
          ...optionalExtPath,
        })
      }),
    )

    const preconditionFailure = Match.value({
      startsWithPatchplane: Str.startsWith('.patchplane/')(normalizedPath),
      prHeadModified: input.prHeadModifiedExtension,
      approvedViaWebAuthn: input.prHeadModificationApprovedViaWebAuthn,
      hasApprovedManifest: input.approvedExtensionManifest !== undefined,
    }).pipe(
      Match.when(
        { startsWithPatchplane: false },
        () =>
          ({
            reason: 'invalid_extension_path' as const,
            extensionPath: input.extensionPath,
          }) as const,
      ),
      Match.when(
        { prHeadModified: true, approvedViaWebAuthn: false },
        () =>
          ({
            reason: 'pr_head_extension_forbidden' as const,
            extensionPath: normalizedPath,
          }) as const,
      ),
      Match.when(
        {
          prHeadModified: true,
          approvedViaWebAuthn: true,
          hasApprovedManifest: false,
        },
        () =>
          ({
            reason: 'missing_approved_extension_manifest' as const,
            extensionPath: normalizedPath,
          }) as const,
      ),
      Match.orElse(() => undefined),
    )
    if (preconditionFailure !== undefined) {
      return yield* ExtensionResolutionError.make(preconditionFailure)
    }

    const approved = yield* Match.value(input.approvedExtensionManifest).pipe(
      Match.when(undefined, () => Effect.undefined),
      Match.orElse((manifest) =>
        validateExtensionManifestMeta({
          manifest,
          expectedPath: normalizedPath,
          expectedOrigin: 'approved_version',
        }),
      ),
    )

    const defaultBranch = yield* Match.value(input.defaultBranchManifest).pipe(
      Match.when(undefined, () => Effect.undefined),
      Match.orElse((manifest) =>
        validateExtensionManifestMeta({
          manifest,
          expectedPath: normalizedPath,
          expectedOrigin: 'default_branch',
        }),
      ),
    )

    if (
      approved === undefined &&
      defaultBranch === undefined &&
      input.defaultBranchRevoked === true
    ) {
      return yield* ExtensionResolutionError.make({
        reason: 'extension_revoked_on_default_branch',
        extensionPath: normalizedPath,
      })
    }

    const mergeBase = yield* Match.value(input.mergeBaseManifest).pipe(
      Match.when(undefined, () => Effect.undefined),
      Match.orElse((manifest) =>
        validateExtensionManifestMeta({
          manifest,
          expectedPath: normalizedPath,
          expectedOrigin: 'merge_base',
        }),
      ),
    )

    const selected: ExtensionManifestRef | undefined =
      approved ?? defaultBranch ?? mergeBase

    if (selected === undefined) {
      return yield* ExtensionResolutionError.make({
        reason: 'missing_extension_source',
        extensionPath: normalizedPath,
      })
    }

    if (
      input.expectedPinnedSha !== undefined &&
      selected.sourceCommitSha !== input.expectedPinnedSha
    ) {
      return yield* ExtensionResolutionError.make({
        reason: 'pinned_sha_mismatch',
        extensionPath: selected.extensionPath,
      })
    }

    return {
      activeManifest: selected,
    }
  }).pipe(
    withObservedSpan('ArchiveAndExtensionGuard.resolveTrustedExtensionPin'),
  )
