import * as Effect from 'effect/Effect'

export async function badAsyncBoundary(flag: boolean, kind: 'a' | 'b' | 'c'): Promise<number> {
  Promise.resolve(1)
  Effect.succeed(2)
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
