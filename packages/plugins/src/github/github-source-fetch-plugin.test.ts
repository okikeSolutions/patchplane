import { describe, expect, it } from '@effect/vitest'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'
import { SourceFetchPort } from '@patchplane/core/ports/SourceFetchPort'
import { sha256BytesHex } from '@patchplane/domain/authority'
import {
  CommitSha,
  InstallationId,
  OrganizationId,
  PullRequestNumber,
  RepositoryNodeId,
} from '@patchplane/domain/ids'
import { runEffectScenario } from '@patchplane/testing'
import {
  GitHubForgeConfig,
  makeStaticInstallationTokenResolver,
} from './github-forge-plugin.ts'
import {
  GitHubGraphQlRepoLocatorLive,
  GitHubSourceFetchPluginLive,
} from './github-source-fetch-plugin.ts'

const encodeBase64 = Schema.encodeEffect(Schema.StringFromBase64)
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const writeAscii = (
  target: Uint8Array,
  offset: number,
  length: number,
  text: string,
): void => {
  const bytes = new TextEncoder().encode(text)
  target.set(bytes.subarray(0, length), offset)
}

const makeTarArchive = (
  entries: ReadonlyArray<{
    readonly name: string
    readonly typeFlag: string
    readonly content?: string
  }>,
): Uint8Array => {
  const blocks: Array<Uint8Array> = []
  for (const entry of entries) {
    const data = new TextEncoder().encode(entry.content ?? '')
    const header = new Uint8Array(512)
    writeAscii(header, 0, 100, entry.name)
    writeAscii(header, 100, 8, '0000644\0')
    writeAscii(header, 108, 8, '0000000\0')
    writeAscii(header, 116, 8, '0000000\0')
    writeAscii(
      header,
      124,
      12,
      `${Str.padStart(11, '0')(data.byteLength.toString(8))}\0`,
    )
    writeAscii(header, 136, 12, '00000000000\0')
    writeAscii(header, 148, 8, '        ')
    writeAscii(header, 156, 1, entry.typeFlag)
    writeAscii(header, 257, 6, 'ustar\0')
    writeAscii(header, 263, 2, '00')
    let checksum = 0
    for (const byte of header) {
      checksum += byte
    }
    writeAscii(
      header,
      148,
      8,
      `${Str.padStart(6, '0')(checksum.toString(8))}\0 `,
    )
    blocks.push(header)
    if (data.byteLength > 0) {
      const paddedLen = Math.ceil(data.byteLength / 512) * 512
      const dataBlock = new Uint8Array(paddedLen)
      dataBlock.set(data, 0)
      blocks.push(dataBlock)
    }
  }
  blocks.push(new Uint8Array(1024))
  const total = Arr.reduce(blocks, 0, (acc, b) => acc + b.byteLength)
  const out = new Uint8Array(total)
  let offset = 0
  for (const block of blocks) {
    out.set(block, offset)
    offset += block.byteLength
  }
  return out
}

const BASE_SHA = CommitSha.make(Str.repeat(40)('a'))
const HEAD_SHA = CommitSha.make(Str.repeat(40)('b'))
const DEFAULT_SHA = CommitSha.make(Str.repeat(40)('c'))
const ORG_ID = OrganizationId.make('org_src_fetch')
const INSTALL_ID = InstallationId.make('44001')
const REPO_NODE_ID = RepositoryNodeId.make('R_kgDO_src_fetch')

describe('GitHubSourceFetchPluginLive Scenarios (ADR 0012 §1.1-1.2 / S-04 / S-11)', () => {
  it.effect(
    'Given GitHub tarball-by-SHA redirects, symlink tarballs, evil redirect hosts, and default-branch/merge-base extension files, When GitHubSourceFetchPluginLive fetches trees and extensions, Then cross-origin redirects strip Authorization, evil redirects fail closed, symlinks are rejected, and extension manifests hash strictly from default/merge-base',
    () =>
      runEffectScenario(({ given, when, then }) =>
        Effect.gen(function* () {
          const state = yield* given(
            'a fake GitHub API + codeload HTTP client serving clean tarballs, symlink tarballs, evil redirects, and base64 extension files',
            Effect.gen(function* () {
              const cleanTar = makeTarArchive([
                {
                  name: 'acme-widget-aaaa/src/index.ts',
                  typeFlag: '0',
                  content: 'export const ok = true\n',
                },
                {
                  name: 'acme-widget-aaaa/README.md',
                  typeFlag: '0',
                  content: '# widget\n',
                },
              ])
              const symlinkTar = makeTarArchive([
                {
                  name: 'acme-widget-bbbb/escape-link',
                  typeFlag: '2',
                },
              ])
              const defaultExtContent = '{"version":2,"checks":["unit"]}\n'
              const defaultExtBase64 = yield* encodeBase64(defaultExtContent)
              const graphqlJson = yield* encodeJson({
                data: {
                  node: {
                    name: 'widget',
                    owner: { login: 'acme' },
                  },
                },
              })
              const extFileJson = yield* encodeJson({
                type: 'file',
                encoding: 'base64',
                size: defaultExtContent.length,
                name: 'config.json',
                path: '.patchplane/config.json',
                content: defaultExtBase64,
                sha: 'deadbeef',
                url: 'https://api.github.com/repos/acme/widget/contents/.patchplane/config.json',
                git_url: null,
                html_url: null,
                download_url: null,
                _links: {
                  git: null,
                  html: null,
                  self: 'https://api.github.com/repos/acme/widget/contents/.patchplane/config.json',
                },
              })
              const notFoundJson = yield* encodeJson({ message: 'Not Found' })
              const seenCodeloadAuthHeaders: Array<string | undefined> = []

              const httpLayer = Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.sync(() => {
                    const url = request.url
                    const response = Match.value(url).pipe(
                      Match.when(
                        Str.endsWith('/graphql'),
                        () =>
                          new Response(graphqlJson, {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                      Match.when(
                        Str.includes(`/tarball/${BASE_SHA}`),
                        () =>
                          new Response(null, {
                            status: 302,
                            headers: {
                              location:
                                'https://codeload.github.com/acme/widget/legacy.tar.gz/clean',
                            },
                          }),
                      ),
                      Match.when(Str.includes('codeload.github.com'), () => {
                        seenCodeloadAuthHeaders.push(
                          request.headers.authorization,
                        )
                        return new Response(cleanTar.slice(), { status: 200 })
                      }),
                      Match.when(
                        Str.includes(`/tarball/${HEAD_SHA}`),
                        () => new Response(symlinkTar.slice(), { status: 200 }),
                      ),
                      Match.when(
                        Str.includes(`/tarball/${DEFAULT_SHA}`),
                        () =>
                          new Response(null, {
                            status: 302,
                            headers: {
                              location: 'https://evil.attacker.invalid/tar.gz',
                            },
                          }),
                      ),
                      Match.when(
                        (u) =>
                          Str.includes('/contents/')(u) &&
                          Str.includes(`ref=${DEFAULT_SHA}`)(u),
                        () =>
                          new Response(extFileJson, {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                      Match.when(
                        Str.includes('/contents/'),
                        () =>
                          new Response(notFoundJson, {
                            status: 404,
                            headers: { 'content-type': 'application/json' },
                          }),
                      ),
                      Match.orElse(
                        () => new Response('unexpected', { status: 400 }),
                      ),
                    )
                    return HttpClientResponse.fromWeb(request, response)
                  }),
                ),
              )

              const forgeLayer = Layer.succeed(GitHubForgeConfig, {
                webhookSecret: Redacted.make('test-whsec'),
                apiBaseUrl: 'https://api.github.com',
                userAgent: 'patchplane-test',
                resolveInstallationToken: makeStaticInstallationTokenResolver(
                  Redacted.make('ghs_install_token_secret'),
                ),
              })

              const pluginLayer = GitHubSourceFetchPluginLive.pipe(
                Layer.provide(GitHubGraphQlRepoLocatorLive),
                Layer.provide(forgeLayer),
                Layer.provide(httpLayer),
              )

              return {
                cleanTar,
                defaultExtContent,
                seenCodeloadAuthHeaders,
                pluginLayer,
              }
            }),
          )

          const outcome = yield* when(
            'clean tarball, symlink tarball, evil redirect, and extension candidates are fetched through SourceFetchPort',
            Effect.gen(function* () {
              const services = yield* Layer.build(state.pluginLayer)
              const sourceFetch = Context.get(services, SourceFetchPort)

              const cleanTree = yield* sourceFetch.fetchTrustedSourceTree({
                organizationId: ORG_ID,
                installationId: INSTALL_ID,
                repositoryNodeId: REPO_NODE_ID,
                pullRequestNumber: PullRequestNumber.make(7),
                commitSha: BASE_SHA,
              })

              const symlinkErr = yield* sourceFetch
                .fetchTrustedSourceTree({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  repositoryNodeId: REPO_NODE_ID,
                  pullRequestNumber: PullRequestNumber.make(7),
                  commitSha: HEAD_SHA,
                })
                .pipe(Effect.flip)

              const evilRedirectErr = yield* sourceFetch
                .fetchTrustedSourceTree({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  repositoryNodeId: REPO_NODE_ID,
                  pullRequestNumber: PullRequestNumber.make(7),
                  commitSha: DEFAULT_SHA,
                })
                .pipe(Effect.flip)

              const extensions =
                yield* sourceFetch.fetchTrustedExtensionCandidates({
                  organizationId: ORG_ID,
                  installationId: INSTALL_ID,
                  repositoryNodeId: REPO_NODE_ID,
                  defaultBranchSha: DEFAULT_SHA,
                  mergeBaseSha: BASE_SHA,
                  extensionPath: '.patchplane/config.json',
                })

              return {
                cleanTree,
                symlinkErr,
                evilRedirectErr,
                extensions,
              }
            }).pipe(Effect.scoped),
          )

          yield* then(
            'clean tarball hashes and validates cleanly with Authorization stripped on codeload, symlinks and evil redirects fail closed, and extension manifest hashes match trusted bytes',
            Effect.sync(() => {
              expect(outcome.cleanTree.tree.tarballSha256).toBe(
                sha256BytesHex(state.cleanTar),
              )
              expect(outcome.cleanTree.tree.fileCount).toBe(2)
              expect(state.seenCodeloadAuthHeaders).toEqual([undefined])

              expect(outcome.symlinkErr._tag).toBe(
                'ArchiveSecurityViolationError',
              )
              Match.value(outcome.symlinkErr).pipe(
                Match.tag('ArchiveSecurityViolationError', (err) => {
                  expect(err.reason).toBe('symlink_forbidden')
                }),
                Match.orElse(() => {
                  expect.unreachable('expected ArchiveSecurityViolationError')
                }),
              )

              expect(outcome.evilRedirectErr._tag).toBe('SourceFetchError')
              Match.value(outcome.evilRedirectErr).pipe(
                Match.tag('SourceFetchError', (err) => {
                  expect(err.reason).toBe('redirect_host_not_allowed')
                }),
                Match.orElse(() => {
                  expect.unreachable('expected SourceFetchError')
                }),
              )

              expect(
                outcome.extensions.defaultBranchManifest?.sourceOrigin,
              ).toBe('default_branch')
              expect(
                outcome.extensions.defaultBranchManifest?.contentSha256,
              ).toBe(
                sha256BytesHex(
                  new TextEncoder().encode(state.defaultExtContent),
                ),
              )
              expect(outcome.extensions.mergeBaseManifest).toBeUndefined()
            }),
          )
        }),
      ),
  )
})
