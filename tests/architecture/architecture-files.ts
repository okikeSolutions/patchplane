import { BunFileSystem, BunPath } from '@effect/platform-bun'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Order from 'effect/Order'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import * as Str from 'effect/String'
import { parseSync } from 'oxc-parser'

const ROOT_URL = new URL('../..', import.meta.url)

/** @stability unstable */
export const ArchitecturePlatformLayer = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
)

/** @stability unstable */
export const getRepoRoot = Effect.gen(function* () {
  const path = yield* Path.Path
  const urlPath = yield* path.fromFileUrl(ROOT_URL)
  return path.resolve(urlPath)
})

/** @stability unstable */
export const readRepoFile = (relPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* getRepoRoot
    return yield* fs.readFileString(path.join(root, relPath))
  })

const walkDir = (
  absDir: string,
  root: string,
): Effect.Effect<
  ReadonlyArray<string>,
  PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const exists = yield* fs.exists(absDir)
    if (!exists) return []
    const entries = yield* fs.readDirectory(absDir)
    const files: Array<string> = []
    for (const entry of entries) {
      if (
        entry === 'node_modules' ||
        entry === 'dist' ||
        entry === '.alchemy'
      ) {
        continue
      }
      const full = path.join(absDir, entry)
      const info = yield* fs.stat(full)
      const discovered = yield* Match.value(info.type).pipe(
        Match.when('Directory', () => walkDir(full, root)),
        Match.when('File', () =>
          Effect.succeed(
            Match.value(
              Str.endsWith('.ts')(entry) || Str.endsWith('.tsx')(entry),
            ).pipe(
              Match.when(true, () => [
                Str.replaceAll('\\', '/')(path.relative(root, full)),
              ]),
              Match.when(false, () => []),
              Match.exhaustive,
            ),
          ),
        ),
        Match.orElse(() => Effect.succeed([])),
      )
      files.push(...discovered)
    }
    return files
  })

/** @stability unstable */
export const listWorkspaceSourceFiles = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* getRepoRoot
  const [pkgFiles, appFiles] = yield* Effect.all(
    [
      walkDir(path.join(root, 'packages'), root),
      walkDir(path.join(root, 'apps'), root),
    ],
    { concurrency: 2 },
  )
  return Arr.sort([...pkgFiles, ...appFiles], Order.String)
})

export const isProductionSourceFile = (relPath: string): boolean =>
  !Str.endsWith('.test.ts')(relPath) && !Str.endsWith('.test.tsx')(relPath)

export const parseSourceAst = (input: {
  readonly file: string
  readonly source: string
}) => parseSync(input.file, input.source)
