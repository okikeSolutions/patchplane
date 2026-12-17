import { BunRuntime, BunServices } from '@effect/platform-bun'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Schema from 'effect/Schema'
import * as Str from 'effect/String'

const EXPECTED_EFFECT_TSGO_VERSION = '0.78.0'
const EXPECTED_TSRS_VERSION = '7.1.0-rc.3'
const ROOT_URL = new URL('..', import.meta.url)

class ToolchainMismatchError extends Schema.TaggedError<
  ToolchainMismatchError,
  { readonly brand: unique symbol }
>()('ToolchainMismatchError', {
  expected: Schema.String,
  actual: Schema.String,
}) {}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const rootUrlPath = yield* path.fromFileUrl(ROOT_URL)
  const root = path.resolve(rootUrlPath)
  const effectTsgoBin = path.resolve(root, 'node_modules/.bin/effect-tsgo')

  const rawOutput = yield* spawner.string(
    ChildProcess.make(
      effectTsgoBin,
      [`tsrs@${EXPECTED_TSRS_VERSION}`, '--version'],
      { cwd: root },
    ),
  )
  const output = Str.trim(rawOutput)

  const expectedToken = `effect-tsgo.${EXPECTED_EFFECT_TSGO_VERSION}`
  const expectedTsrs = `tsrs ${EXPECTED_TSRS_VERSION}`

  if (
    !Str.includes(expectedToken)(output) ||
    !Str.includes(expectedTsrs)(output)
  ) {
    return yield* ToolchainMismatchError.make({
      expected: `${expectedToken} / ${expectedTsrs}`,
      actual: output,
    })
  }

  return yield* Effect.sync(() => {
    process.stdout.write(`Verified toolchain: ${output}\n`)
  })
})

const main = BunServices.layer.pipe(
  Layer.build,
  Effect.flatMap((services) => Effect.provide(program, services)),
  Effect.scoped,
)

BunRuntime.runMain(main)
