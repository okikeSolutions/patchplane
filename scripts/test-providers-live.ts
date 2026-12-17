import { BunRuntime, BunServices } from '@effect/platform-bun'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Match from 'effect/Match'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Schema from 'effect/Schema'

const REPO_ROOT_URL = new URL('..', import.meta.url)

class LiveProviderRunnerError extends Schema.TaggedError<
  LiveProviderRunnerError,
  { readonly brand: unique symbol }
>()('LiveProviderRunnerError', {
  exitCode: Schema.Int,
}) {}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const rootUrlPath = yield* path.fromFileUrl(REPO_ROOT_URL)
  const rootPath = path.resolve(rootUrlPath)
  const localEnvPath = path.join(rootPath, '.env.local')
  const mainRepoEnvPath = '/Volumes/WorkSSD/repos/patchplane/.env.local'

  const hasLocalEnv = yield* fs.exists(localEnvPath)
  const hasMainEnv = yield* fs.exists(mainRepoEnvPath)

  const envFileArgs: ReadonlyArray<string> = Match.value({
    hasLocalEnv,
    hasMainEnv,
  }).pipe(
    Match.when({ hasLocalEnv: true, hasMainEnv: true }, () => [
      `--env-file=${mainRepoEnvPath}`,
      `--env-file=${localEnvPath}`,
    ]),
    Match.when({ hasLocalEnv: true, hasMainEnv: false }, () => [
      `--env-file=${localEnvPath}`,
    ]),
    Match.when({ hasLocalEnv: false, hasMainEnv: true }, () => [
      `--env-file=${mainRepoEnvPath}`,
    ]),
    Match.orElse(() => []),
  )

  yield* Console.log(
    '[live-providers] Running tests/integration/live-providers.test.ts against live WorkOS + GitHub App APIs...',
  )

  const cmd = ChildProcess.make(
    'bun',
    [
      ...envFileArgs,
      'x',
      'vitest',
      'run',
      '--project',
      'integration',
      'tests/integration/live-providers.test.ts',
    ],
    {
      cwd: rootPath,
      stdout: 'inherit',
      stderr: 'inherit',
      extendEnv: true,
    },
  )

  const exitCode = yield* Effect.scoped(
    spawner.spawn(cmd).pipe(Effect.flatMap((handle) => handle.exitCode)),
  )

  if (Number(exitCode) !== 0) {
    return yield* LiveProviderRunnerError.make({ exitCode: Number(exitCode) })
  }
  return undefined
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
