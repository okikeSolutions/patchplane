import * as E from 'effect'
import * as Effect from 'effect/Effect'

export async function badAsyncBoundary(
  flag: boolean,
  kind: 'a' | 'b' | 'c',
): Promise<number> {
  Promise.resolve(1)
  Effect.succeed(2)
  await Effect.runPromise(Effect.void)
  E.Effect.runSync(Effect.void)
  const { runPromise } = Effect
  await runPromise(Effect.void)
  Effect.forkDetach(Effect.void)
  Effect.sync(() => {
    throw new Error('untyped defect')
  })
  const badQueueOptions = { deduplicate: 'untilExecuted' as const }
  void badQueueOptions
  const simpleTernary = flag ? 1 : 2
  const nestedTernary = flag ? (kind === 'a' ? 10 : 20) : 30
  switch (kind) {
    case 'a':
      return simpleTernary
    case 'b':
      return nestedTernary
    case 'c':
      return 3
  }
}
