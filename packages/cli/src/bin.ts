#!/usr/bin/env bun
import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Command } from 'effect/cli'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { CLI_VERSION, patchplaneCommand } from './index.ts'

const cliProgram = Command.run(patchplaneCommand, {
  version: CLI_VERSION,
})

const main = BunServices.layer.pipe(
  Layer.build,
  Effect.flatMap((services) => Effect.provide(cliProgram, services)),
  Effect.scoped,
)

BunRuntime.runMain(main)
