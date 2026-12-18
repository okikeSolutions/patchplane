import * as GitHubCredentials from '@distilled.cloud/github/Credentials'
import * as GitHubRepos from '@distilled.cloud/github/repos'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as Str from 'effect/String'
import {
  SourceFetchError,
  SourceFetchPort,
  type SourceFetchPortShape,
} from '@patchplane/core/ports/SourceFetchPort'
import { validateTrustedArchiveEntries } from '@patchplane/core/services/ArchiveAndExtensionGuard'
import { sha256BytesHex } from '@patchplane/domain/authority'
import {
  ArchiveSecurityViolationError,
  ExtensionResolutionError,
} from '@patchplane/domain/errors'
import type {
  CommitSha,
  InstallationId,
  OrganizationId,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import {
  type ArchiveEntryKind,
  type ArchiveEntryMetadata,
  DEFAULT_ARCHIVE_POLICY_LIMITS,
  type ExtensionManifestRef,
} from '@patchplane/domain/verifier'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { GitHubForgeConfig } from './github-forge-plugin.ts'

export interface GitHubRepoSlug {
  readonly owner: string
  readonly repo: string
}

export interface GitHubRepoLocatorShape {
  readonly resolveRepositorySlug: (input: {
    readonly organizationId: OrganizationId
    readonly installationId: InstallationId
    readonly repositoryNodeId: RepositoryNodeId
  }) => Effect.Effect<GitHubRepoSlug, SourceFetchError>
}

export class GitHubRepoLocator extends Context.Service<
  GitHubRepoLocator,
  GitHubRepoLocatorShape
>()(
  '@patchplane/plugins/github/github-source-fetch-plugin/GitHubRepoLocator',
) {}

const GraphQlRepoResponseSchema = Schema.Struct({
  data: Schema.Struct({
    node: Schema.NullOr(
      Schema.Struct({
        name: Schema.NonEmptyString,
        owner: Schema.Struct({
          login: Schema.NonEmptyString,
        }),
      }),
    ),
  }),
})
const decodeGraphQlRepoResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GraphQlRepoResponseSchema),
)

/**
 * Resolves a GitHub `RepositoryNodeId` to `{ owner, repo }` using GitHub's
 * GraphQL `node(id: $id)` query authenticated with a short-lived installation
 * token (works identically on Cloudflare Workers, Bun, and Node).
 *
 * @stability unstable
 */
export const GitHubGraphQlRepoLocatorLive: Layer.Layer<
  GitHubRepoLocator,
  never,
  GitHubForgeConfig | HttpClient.HttpClient
> = Layer.effect(
  GitHubRepoLocator,
  Effect.gen(function* () {
    const forgeConfig = yield* GitHubForgeConfig
    const httpClient = yield* HttpClient.HttpClient

    const service: GitHubRepoLocatorShape = {
      resolveRepositorySlug: ({ installationId, repositoryNodeId }) =>
        Effect.gen(function* () {
          const token = yield* forgeConfig
            .resolveInstallationToken(installationId)
            .pipe(
              Effect.mapError((err) =>
                SourceFetchError.make({
                  operation: 'GitHubSourceFetch.resolveRepositorySlug',
                  reason: err.reason,
                }),
              ),
            )
          const apiBase = Str.replace(
            /\/+$/,
            '',
          )(forgeConfig.apiBaseUrl ?? GitHubCredentials.DEFAULT_API_BASE_URL)
          const userAgent =
            forgeConfig.userAgent ?? GitHubCredentials.DEFAULT_USER_AGENT
          const request = HttpClientRequest.post(`${apiBase}/graphql`).pipe(
            HttpClientRequest.setHeader(
              'Authorization',
              `Bearer ${Redacted.value(token)}`,
            ),
            HttpClientRequest.setHeader('User-Agent', userAgent),
            HttpClientRequest.setHeader('Accept', 'application/json'),
            HttpClientRequest.bodyJsonUnsafe({
              query:
                'query($id: ID!) { node(id: $id) { ... on Repository { name owner { login } } } }',
              variables: { id: String(repositoryNodeId) },
            }),
          )
          const response = yield* httpClient.execute(request).pipe(
            Effect.mapError((err) =>
              SourceFetchError.make({
                operation: 'GitHubSourceFetch.resolveRepositorySlug',
                reason: err._tag,
              }),
            ),
          )
          if (response.status < 200 || response.status >= 300) {
            return yield* SourceFetchError.make({
              operation: 'GitHubSourceFetch.resolveRepositorySlug',
              reason: `http_${response.status}`,
            })
          }
          const rawBody = yield* response.text.pipe(
            Effect.mapError(() =>
              SourceFetchError.make({
                operation: 'GitHubSourceFetch.resolveRepositorySlug',
                reason: 'invalid_response_body',
              }),
            ),
          )
          const parsed = yield* decodeGraphQlRepoResponse(rawBody).pipe(
            Effect.mapError(() =>
              SourceFetchError.make({
                operation: 'GitHubSourceFetch.resolveRepositorySlug',
                reason: 'invalid_graphql_response',
              }),
            ),
          )
          const node = parsed.data.node
          if (node === null) {
            return yield* SourceFetchError.make({
              operation: 'GitHubSourceFetch.resolveRepositorySlug',
              reason: 'repository_not_found',
            })
          }
          return {
            owner: node.owner.login,
            repo: node.name,
          }
        }).pipe(
          withObservedSpan('GitHubSourceFetch.resolveRepositorySlug', {
            installationId,
            repositoryNodeId,
          }),
        ),
    }

    return service
  }),
)

const ALLOWED_TARBALL_REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  'codeload.github.com',
  'objects.githubusercontent.com',
])

const isRedirectStatus = (status: number): boolean =>
  status === 301 || status === 302 || status === 307 || status === 308

const decodeOctalField = (
  buffer: Uint8Array,
  start: number,
  length: number,
): number => {
  const slice = buffer.subarray(start, start + length)
  const raw = Str.trim(
    Str.replace(/\0.*$/, '')(new TextDecoder('ascii').decode(slice)),
  )
  if (raw === '') {
    return 0
  }
  const parsed = Number.parseInt(raw, 8)
  return Match.value(Number.isSafeInteger(parsed) && parsed >= 0).pipe(
    Match.when(true, () => parsed),
    Match.when(false, () => -1),
    Match.exhaustive,
  )
}

const decodeTarString = (
  buffer: Uint8Array,
  start: number,
  length: number,
): string => {
  const slice = buffer.subarray(start, start + length)
  let end = slice.length
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] === 0) {
      end = i
      break
    }
  }
  return new TextDecoder('utf-8').decode(slice.subarray(0, end))
}

const isZeroTarBlock = (buffer: Uint8Array, offset: number): boolean => {
  const limit = Math.min(offset + 512, buffer.length)
  for (let i = offset; i < limit; i += 1) {
    if (buffer[i] !== 0) {
      return false
    }
  }
  return true
}

const mapTarTypeFlag = (typeFlag: string): ArchiveEntryKind | 'pax' | 'gnu' =>
  Match.value(typeFlag).pipe(
    Match.when('', () => 'file' as const),
    Match.when('\0', () => 'file' as const),
    Match.when('0', () => 'file' as const),
    Match.when('1', () => 'hardlink' as const),
    Match.when('2', () => 'symlink' as const),
    Match.when('3', () => 'character_device' as const),
    Match.when('4', () => 'block_device' as const),
    Match.when('5', () => 'directory' as const),
    Match.when('6', () => 'fifo' as const),
    Match.when('x', () => 'pax' as const),
    Match.when('g', () => 'pax' as const),
    Match.when('L', () => 'gnu' as const),
    Match.orElse(() => 'character_device' as const),
  )

const stripGitHubTarRootPrefix = (rawPath: string): string => {
  const cleaned = Str.replace(/^\.\//, '')(rawPath)
  const slashIdx = Str.indexOf('/')(cleaned)
  return Option.match(slashIdx, {
    onNone: () => '',
    onSome: (index) => Str.slice(index + 1)(cleaned),
  })
}

const parsePaxPathOverride = (payload: Uint8Array): string | undefined => {
  const text = new TextDecoder('utf-8').decode(payload)
  const lines = Str.split('\n')(text)
  for (const line of lines) {
    const spaceIdx = Str.indexOf(' ')(line)
    if (Option.isSome(spaceIdx)) {
      const rest = Str.slice(spaceIdx.value + 1)(line)
      if (Str.startsWith('path=')(rest)) {
        return Str.slice(5)(rest)
      }
    }
  }
  return undefined
}

/**
 * Pure POSIX USTAR/PAX tar metadata inspector (zero filesystem extraction,
 * zero `node:fs` / `node:zlib` imports). Enforces file-count and total-byte
 * ceilings while inspecting headers so bombs and hostile entries fail closed.
 */
export const inspectTarEntries = (input: {
  readonly tarBytes: Uint8Array
  readonly maxFiles: number
  readonly maxTotalBytes: number
}): Effect.Effect<
  ReadonlyArray<ArchiveEntryMetadata>,
  ArchiveSecurityViolationError
> =>
  Effect.suspend(() => {
    const entries: Array<ArchiveEntryMetadata> = []
    let offset = 0
    let pendingPaxPath: string | undefined = undefined
    let pendingGnuLongName: string | undefined = undefined
    let totalBytes = 0

    while (offset + 512 <= input.tarBytes.length) {
      if (isZeroTarBlock(input.tarBytes, offset)) {
        break
      }
      const nameField = decodeTarString(input.tarBytes, offset, 100)
      const size = decodeOctalField(input.tarBytes, offset + 124, 12)
      const typeFlag = decodeTarString(input.tarBytes, offset + 156, 1)
      const prefixField = decodeTarString(input.tarBytes, offset + 345, 155)
      if (size < 0) {
        return Effect.fail(
          ArchiveSecurityViolationError.make({
            reason: 'invalid_entry_size',
          }),
        )
      }
      const dataStart = offset + 512
      const dataEnd = dataStart + size
      const nextOffset = dataStart + Math.ceil(size / 512) * 512
      if (dataEnd > input.tarBytes.length) {
        return Effect.fail(
          ArchiveSecurityViolationError.make({
            reason: 'invalid_entry_size',
          }),
        )
      }

      const kind = mapTarTypeFlag(typeFlag)
      if (kind === 'pax') {
        if (typeFlag === 'x') {
          pendingPaxPath = parsePaxPathOverride(
            input.tarBytes.subarray(dataStart, dataEnd),
          )
        }
        offset = nextOffset
        continue
      }
      if (kind === 'gnu') {
        pendingGnuLongName = Str.replace(
          /\0+$/,
          '',
        )(
          new TextDecoder('utf-8').decode(
            input.tarBytes.subarray(dataStart, dataEnd),
          ),
        )
        offset = nextOffset
        continue
      }

      const combinedRawPath = Match.value({
        pax: pendingPaxPath,
        gnu: pendingGnuLongName,
        hasPrefix: prefixField.length > 0,
      }).pipe(
        Match.when({ pax: Match.string }, ({ pax }) => pax),
        Match.when({ gnu: Match.string }, ({ gnu }) => gnu),
        Match.when({ hasPrefix: true }, () => `${prefixField}/${nameField}`),
        Match.orElse(() => nameField),
      )
      pendingPaxPath = undefined
      pendingGnuLongName = undefined

      const stripped = stripGitHubTarRootPrefix(combinedRawPath)
      if (stripped !== '' && stripped !== '/') {
        const trimmedPath = Str.replace(/\/+$/, '')(stripped)
        if (trimmedPath !== '') {
          if (entries.length + 1 > input.maxFiles) {
            return Effect.fail(
              ArchiveSecurityViolationError.make({
                reason: 'file_count_exceeded',
                entryPath: trimmedPath,
              }),
            )
          }
          totalBytes += size
          if (totalBytes > input.maxTotalBytes) {
            return Effect.fail(
              ArchiveSecurityViolationError.make({
                reason: 'total_bytes_exceeded',
                entryPath: trimmedPath,
              }),
            )
          }
          entries.push({
            path: trimmedPath,
            kind,
            byteSize: size,
          })
        }
      }

      offset = nextOffset
    }

    return Effect.succeed(entries)
  })

const isGzipMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b

const concatChunks = (
  chunks: ReadonlyArray<Uint8Array>,
  totalLength: number,
): Uint8Array => {
  const out = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const decompressGzipBounded = (input: {
  readonly bytes: Uint8Array
  readonly maxUncompressedBytes: number
}): Effect.Effect<
  Uint8Array,
  ArchiveSecurityViolationError | SourceFetchError
> => {
  if (!isGzipMagic(input.bytes)) {
    return Effect.succeed(input.bytes)
  }
  const stream = Stream.fromReadableStream<Uint8Array, SourceFetchError>({
    evaluate: () => {
      const copied = new Uint8Array(input.bytes.byteLength)
      copied.set(input.bytes)
      const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          controller.enqueue(copied)
          controller.close()
        },
      })
      return source.pipeThrough(new DecompressionStream('gzip'))
    },
    onError: () =>
      SourceFetchError.make({
        operation: 'GitHubSourceFetch.decompressTarball',
        reason: 'gzip_decompression_failed',
      }),
  })
  // Allow tar header padding overhead (up to 4 MiB or 2x cap) while still
  // halting decompression bombs mid-stream before memory exhaustion.
  const hardCeiling = input.maxUncompressedBytes + 4 * 1024 * 1024
  return Stream.runFoldEffect(
    stream,
    () => ({ chunks: [] as Array<Uint8Array>, total: 0 }),
    (acc, chunk) => {
      const nextTotal = acc.total + chunk.byteLength
      if (nextTotal > hardCeiling) {
        return Effect.fail(
          ArchiveSecurityViolationError.make({
            reason: 'total_bytes_exceeded',
          }),
        )
      }
      acc.chunks.push(chunk)
      return Effect.succeed({ chunks: acc.chunks, total: nextTotal })
    },
  ).pipe(Effect.map(({ chunks, total }) => concatChunks(chunks, total)))
}

const parseStrictHttpsUrl = (
  raw: string,
  operation: string,
): Effect.Effect<URL, SourceFetchError> =>
  Effect.try({
    try: () => new URL(raw),
    catch: () =>
      SourceFetchError.make({
        operation,
        reason: 'invalid_redirect_url',
      }),
  }).pipe(
    Effect.filterOrFail(
      (parsed) => parsed.protocol === 'https:',
      () =>
        SourceFetchError.make({
          operation,
          reason: 'insecure_redirect_scheme',
        }),
    ),
  )

const decodeBase64String = Schema.decodeUnknownEffect(Schema.StringFromBase64)

const decodeGitHubBase64Content = (
  rawBase64: string,
): Effect.Effect<Uint8Array, SourceFetchError> =>
  decodeBase64String(Str.replace(/\s+/g, '')(rawBase64)).pipe(
    Effect.mapBoth({
      onSuccess: (decoded) => new TextEncoder().encode(decoded),
      onFailure: () =>
        SourceFetchError.make({
          operation: 'GitHubSourceFetch.decodeExtensionContent',
          reason: 'invalid_base64_content',
        }),
    }),
  )

/**
 * Live Cloudflare-Workers-compatible GitHub `SourceFetchPort` adapter
 * (ADR 0012 §1.1–1.2 / S-04 / S-11 / N-2):
 * - Fetches immutable commit tarballs strictly via GitHub REST tarball-by-SHA
 *   with zero `git` binary execution and zero LFS credential forwarding.
 * - Enforces HTTPS-only allowlisted redirect hosts (`codeload.github.com`,
 *   `objects.githubusercontent.com`, or configured `apiBaseUrl` origin) and
 *   strips `Authorization` headers on cross-origin redirects.
 * - Streams gzip decompression with bounded memory, inspects every POSIX tar
 *   header in memory, rejects symlinks/hardlinks/traversals/`.git` via
 *   `validateTrustedArchiveEntries`, and returns `(commitSha, tarballSha256)`.
 * - Fetches repo-versioned `.patchplane/*` manifests strictly at
 *   `defaultBranchSha` and `mergeBaseSha` — never from the PR head SHA.
 *
 * @stability unstable
 */
export const GitHubSourceFetchPluginLive: Layer.Layer<
  SourceFetchPort,
  never,
  GitHubForgeConfig | GitHubRepoLocator | HttpClient.HttpClient
> = Layer.effect(
  SourceFetchPort,
  Effect.gen(function* () {
    const forgeConfig = yield* GitHubForgeConfig
    const repoLocator = yield* GitHubRepoLocator
    const httpClient = yield* HttpClient.HttpClient

    const apiBase = Str.replace(
      /\/+$/,
      '',
    )(forgeConfig.apiBaseUrl ?? GitHubCredentials.DEFAULT_API_BASE_URL)
    const userAgent =
      forgeConfig.userAgent ?? GitHubCredentials.DEFAULT_USER_AGENT

    const fetchExtensionAtCommit = (input: {
      readonly installationId: InstallationId
      readonly owner: string
      readonly repo: string
      readonly extensionPath: string
      readonly commitSha: CommitSha
      readonly origin: 'default_branch' | 'merge_base'
    }): Effect.Effect<
      ExtensionManifestRef | undefined,
      SourceFetchError | ExtensionResolutionError
    > =>
      Effect.gen(function* () {
        const token = yield* forgeConfig
          .resolveInstallationToken(input.installationId)
          .pipe(
            Effect.mapError((err) =>
              SourceFetchError.make({
                operation: 'GitHubSourceFetch.fetchExtensionAtCommit',
                reason: err.reason,
              }),
            ),
          )
        const callContext = Context.make(
          GitHubCredentials.Credentials,
          Effect.succeed({
            token,
            apiBaseUrl: apiBase,
            userAgent,
          }),
        ).pipe(Context.add(HttpClient.HttpClient, httpClient))

        const contentOutcome = yield* GitHubRepos.getContent({
          owner: input.owner,
          repo: input.repo,
          path: input.extensionPath,
          ref: String(input.commitSha),
        }).pipe(
          Effect.provide(callContext),
          Effect.map((value) => ({ found: true as const, value })),
          Effect.catchTag('NotFound', () =>
            Effect.succeed({ found: false as const }),
          ),
          Effect.mapError((err) =>
            SourceFetchError.make({
              operation: 'GitHubSourceFetch.fetchExtensionAtCommit',
              reason: err._tag,
            }),
          ),
        )

        return yield* Match.value(contentOutcome).pipe(
          Match.when({ found: false }, () => Effect.undefined),
          Match.when({ found: true }, ({ value: item }) =>
            Match.value(item).pipe(
              Match.when({ type: 'file' }, (fileItem) =>
                decodeGitHubBase64Content(fileItem.content).pipe(
                  Effect.map((rawBytes) => ({
                    extensionPath: input.extensionPath,
                    sourceOrigin: input.origin,
                    sourceCommitSha: input.commitSha,
                    contentSha256: sha256BytesHex(rawBytes),
                  })),
                ),
              ),
              Match.orElse(() =>
                Effect.fail(
                  ExtensionResolutionError.make({
                    reason: 'invalid_extension_path',
                    extensionPath: input.extensionPath,
                  }),
                ),
              ),
            ),
          ),
          Match.exhaustive,
        )
      })

    const service: SourceFetchPortShape = {
      fetchTrustedSourceTree: (input) =>
        Effect.gen(function* () {
          const limits = input.limits ?? DEFAULT_ARCHIVE_POLICY_LIMITS
          const slug = yield* repoLocator.resolveRepositorySlug({
            organizationId: input.organizationId,
            installationId: input.installationId,
            repositoryNodeId: input.repositoryNodeId,
          })
          const token = yield* forgeConfig
            .resolveInstallationToken(input.installationId)
            .pipe(
              Effect.mapError((err) =>
                SourceFetchError.make({
                  operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
                  reason: err.reason,
                }),
              ),
            )
          const apiOrigin = yield* parseStrictHttpsUrl(
            apiBase,
            'GitHubSourceFetch.fetchTrustedSourceTree',
          ).pipe(Effect.map((u) => u.origin))

          const tarballUrl = `${apiBase}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/tarball/${encodeURIComponent(String(input.commitSha))}`
          const initialReq = HttpClientRequest.get(tarballUrl).pipe(
            HttpClientRequest.setHeader(
              'Authorization',
              `Bearer ${Redacted.value(token)}`,
            ),
            HttpClientRequest.setHeader('User-Agent', userAgent),
            HttpClientRequest.setHeader(
              'Accept',
              'application/vnd.github+json',
            ),
          )
          const initialRes = yield* httpClient.execute(initialReq).pipe(
            Effect.mapError((err) =>
              SourceFetchError.make({
                operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
                reason: err._tag,
              }),
            ),
          )

          const finalRes = yield* Match.value(
            isRedirectStatus(initialRes.status),
          ).pipe(
            Match.when(false, () => Effect.succeed(initialRes)),
            Match.when(true, () =>
              Effect.gen(function* () {
                const location = initialRes.headers.location
                if (location === undefined || location === '') {
                  return yield* SourceFetchError.make({
                    operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
                    reason: 'missing_redirect_location',
                  })
                }
                const targetUrl = yield* parseStrictHttpsUrl(
                  location,
                  'GitHubSourceFetch.fetchTrustedSourceTree',
                )
                const sameOrigin = targetUrl.origin === apiOrigin
                const hostAllowed =
                  sameOrigin ||
                  ALLOWED_TARBALL_REDIRECT_HOSTS.has(
                    Str.toLowerCase(targetUrl.hostname),
                  )
                if (!hostAllowed) {
                  return yield* SourceFetchError.make({
                    operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
                    reason: 'redirect_host_not_allowed',
                  })
                }
                const baseRedirectReq = HttpClientRequest.get(
                  targetUrl.toString(),
                ).pipe(HttpClientRequest.setHeader('User-Agent', userAgent))
                const redirectReq = Match.value(sameOrigin).pipe(
                  Match.when(true, () =>
                    HttpClientRequest.setHeader(
                      'Authorization',
                      `Bearer ${Redacted.value(token)}`,
                    )(baseRedirectReq),
                  ),
                  Match.when(false, () => baseRedirectReq),
                  Match.exhaustive,
                )
                return yield* httpClient.execute(redirectReq).pipe(
                  Effect.mapError((err) =>
                    SourceFetchError.make({
                      operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
                      reason: err._tag,
                    }),
                  ),
                )
              }),
            ),
            Match.exhaustive,
          )

          if (finalRes.status < 200 || finalRes.status >= 300) {
            return yield* SourceFetchError.make({
              operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
              reason: `http_${finalRes.status}`,
            })
          }

          const rawArrayBuffer = yield* finalRes.arrayBuffer.pipe(
            Effect.mapError(() =>
              SourceFetchError.make({
                operation: 'GitHubSourceFetch.fetchTrustedSourceTree',
                reason: 'tarball_read_failed',
              }),
            ),
          )
          const compressedBytes = new Uint8Array(rawArrayBuffer)
          const tarballSha256 = sha256BytesHex(compressedBytes)

          const tarBytes = yield* decompressGzipBounded({
            bytes: compressedBytes,
            maxUncompressedBytes: limits.maxTotalBytes,
          })

          const entries = yield* inspectTarEntries({
            tarBytes,
            maxFiles: limits.maxFiles,
            maxTotalBytes: limits.maxTotalBytes,
          })

          const tree = yield* validateTrustedArchiveEntries({
            commitSha: input.commitSha,
            tarballSha256,
            entries,
            limits,
          })

          return { tree, entries }
        }).pipe(
          withObservedSpan('GitHubSourceFetch.fetchTrustedSourceTree', {
            organizationId: input.organizationId,
            commitSha: input.commitSha,
          }),
        ),

      fetchTrustedExtensionCandidates: (input) =>
        Effect.gen(function* () {
          const slug = yield* repoLocator.resolveRepositorySlug({
            organizationId: input.organizationId,
            installationId: input.installationId,
            repositoryNodeId: input.repositoryNodeId,
          })
          const defaultBranchManifest = yield* fetchExtensionAtCommit({
            installationId: input.installationId,
            owner: slug.owner,
            repo: slug.repo,
            extensionPath: input.extensionPath,
            commitSha: input.defaultBranchSha,
            origin: 'default_branch',
          })
          const mergeBaseManifest = yield* fetchExtensionAtCommit({
            installationId: input.installationId,
            owner: slug.owner,
            repo: slug.repo,
            extensionPath: input.extensionPath,
            commitSha: input.mergeBaseSha,
            origin: 'merge_base',
          })
          const optionalDefault = Match.value(defaultBranchManifest).pipe(
            Match.when(Match.undefined, () => ({})),
            Match.orElse((manifest) => ({ defaultBranchManifest: manifest })),
          )
          const optionalMergeBase = Match.value(mergeBaseManifest).pipe(
            Match.when(Match.undefined, () => ({})),
            Match.orElse((manifest) => ({ mergeBaseManifest: manifest })),
          )
          return {
            ...optionalDefault,
            ...optionalMergeBase,
          }
        }).pipe(
          withObservedSpan(
            'GitHubSourceFetch.fetchTrustedExtensionCandidates',
            {
              organizationId: input.organizationId,
              defaultBranchSha: input.defaultBranchSha,
              mergeBaseSha: input.mergeBaseSha,
            },
          ),
        ),
    }

    return service
  }),
)
