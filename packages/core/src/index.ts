import * as Effect from 'effect/Effect'
import type { ChangeRequestCommandRef } from '@patchplane/contracts'
import type { ChangeRequestKey } from '@patchplane/domain'
import { withObservedSpan } from '@patchplane/observability'

/**
 * Phase-0 vendor-agnostic core seam.
 * Phase 1 adds `ChangeRequestEntity`, `OrganizationInboxEntity`, and `AuthorityService`.
 */
export const formatChangeRequestKey = (key: ChangeRequestKey): string =>
  String(key)

export const describeCommandRef = Effect.fn('Core.describeCommandRef')(
  function* (ref: ChangeRequestCommandRef) {
    return yield* Effect.succeed(
      `${formatChangeRequestKey(ref.changeRequestKey)}#${ref.commandId}`,
    ).pipe(
      withObservedSpan('Core.describeCommandRef.inner', {
        organizationId: ref.organizationId,
        surface: ref.surface,
      }),
    )
  },
)
