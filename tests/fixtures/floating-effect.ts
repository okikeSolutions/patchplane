import * as Effect from 'effect/Effect'

export const badFloatingEffect = () => {
  Effect.succeed(42)
}
