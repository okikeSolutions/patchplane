import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import { Entity } from 'effect/cluster'
import * as Effect from 'effect/Effect'
import * as Ref from 'effect/Ref'
import { OrganizationInboxEntity } from '@patchplane/contracts/cluster'
import {
  type InboxEvent,
  LIVE_PERMISSION_MAX_AGE_MS,
} from '@patchplane/domain/authority'
import { AuthorizationDeniedError } from '@patchplane/domain/errors'
import type { UserId } from '@patchplane/domain/ids'
import { recordAuthDenied } from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { AuthorityStore } from '../ports/AuthorityStore.ts'

const MAX_RETAINED_INBOX_EVENTS = 250

interface OrgInboxState {
  readonly version: number
  readonly events: ReadonlyArray<InboxEvent>
  readonly revokedUsers: ReadonlySet<UserId>
}

/**
 * Stateless per-organization live fan-out entity (ADR 0011 §1).
 *
 * - Addressed by `OrganizationId` (enforces `payload.organizationId === entityId`).
 * - Assigns monotonic `inboxVersion` numbers.
 * - Filters every returned event per subscriber using live repository permissions.
 * - Actively evicts revoked subscribers (session expiry, GitHub membership
 *   revocation webhooks, or permission TTL expiry).
 *
 * @stability unstable
 */
export const OrganizationInboxEntityLive = OrganizationInboxEntity.toLayer(
  Effect.gen(function* () {
    const address = yield* Entity.CurrentAddress
    const store = yield* AuthorityStore
    const stateRef = yield* Ref.make<OrgInboxState>({
      version: 0,
      events: [],
      revokedUsers: new Set(),
    })

    const assertEntityOrg = (organizationId: string) =>
      Effect.gen(function* () {
        if (organizationId !== address.entityId) {
          yield* recordAuthDenied({
            surface: 'web_inbox',
            reason: 'tenant_mismatch',
          })
          return yield* AuthorizationDeniedError.make({
            reason: 'tenant_mismatch',
            surface: 'web_inbox',
          })
        }
        return undefined
      })

    return OrganizationInboxEntity.of({
      PublishDecisionUpdate: (envelope) =>
        Effect.gen(function* () {
          yield* assertEntityOrg(envelope.payload.organizationId)
          const nowMs = yield* Clock.currentTimeMillis
          const inboxVersion = yield* Ref.modify(
            stateRef,
            (state): readonly [number, OrgInboxState] => {
              const nextVersion = state.version + 1
              const event: InboxEvent = {
                inboxVersion: nextVersion,
                organizationId: envelope.payload.organizationId,
                repositoryNodeId: envelope.payload.repositoryNodeId,
                changeRequestKey: envelope.payload.changeRequestKey,
                decisionVersion: envelope.payload.decisionVersion,
                eventType: envelope.payload.eventType,
                emittedAtMs: nowMs,
              }
              const appended = [...state.events, event]
              const trimmed = Arr.takeRight(appended, MAX_RETAINED_INBOX_EVENTS)
              return [
                nextVersion,
                {
                  ...state,
                  version: nextVersion,
                  events: trimmed,
                },
              ]
            },
          )
          return { inboxVersion }
        }).pipe(
          withObservedSpan('OrganizationInboxEntity.PublishDecisionUpdate', {
            organizationId: envelope.payload.organizationId,
            eventType: envelope.payload.eventType,
          }),
        ),

      GetFilteredEvents: (envelope) =>
        Effect.gen(function* () {
          yield* assertEntityOrg(envelope.payload.organizationId)
          const state = yield* Ref.get(stateRef)
          if (state.revokedUsers.has(envelope.payload.actorUserId)) {
            return {
              inboxVersion: state.version,
              events: [],
              evicted: true,
            }
          }

          const nowMs = yield* Clock.currentTimeMillis
          const candidateEvents = Arr.filter(
            state.events,
            (evt) => evt.inboxVersion > envelope.payload.sinceVersion,
          )
          const permitted: Array<InboxEvent> = []
          const repoCache = new Map<string, boolean>()

          for (const evt of candidateEvents) {
            const repoKey = String(evt.repositoryNodeId)
            let allowed = repoCache.get(repoKey)
            if (allowed === undefined) {
              const perm = yield* store.checkLiveRepoPermission({
                organizationId: envelope.payload.organizationId,
                repositoryNodeId: evt.repositoryNodeId,
                userId: envelope.payload.actorUserId,
              })
              const fresh =
                nowMs - perm.verifiedAtMs <= LIVE_PERMISSION_MAX_AGE_MS
              allowed = fresh && perm.permission !== 'none'
              repoCache.set(repoKey, allowed)
            }
            if (allowed) {
              permitted.push(evt)
            }
          }

          return {
            inboxVersion: state.version,
            events: permitted,
            evicted: false,
          }
        }).pipe(
          withObservedSpan('OrganizationInboxEntity.GetFilteredEvents', {
            organizationId: envelope.payload.organizationId,
          }),
        ),

      RevokeSubscriberAccess: (envelope) =>
        Effect.gen(function* () {
          yield* assertEntityOrg(envelope.payload.organizationId)
          yield* Ref.update(stateRef, (state) => {
            const nextRevoked = new Set(state.revokedUsers)
            nextRevoked.add(envelope.payload.actorUserId)
            return {
              ...state,
              revokedUsers: nextRevoked,
            }
          })
        }).pipe(
          withObservedSpan('OrganizationInboxEntity.RevokeSubscriberAccess', {
            organizationId: envelope.payload.organizationId,
            reason: envelope.payload.reason,
          }),
        ),
    })
  }),
)
