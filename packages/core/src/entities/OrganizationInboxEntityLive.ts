import * as Clock from 'effect/Clock'
import { Entity } from 'effect/cluster'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import { OrganizationInboxEntity } from '@patchplane/contracts/cluster'
import type { InboxEvent } from '@patchplane/domain/authority'
import { AuthorizationDeniedError } from '@patchplane/domain/errors'
import { parseChangeRequestKey } from '@patchplane/domain/ids'
import { recordAuthDenied } from '@patchplane/observability/Metrics'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { AuthorityStore } from '../ports/AuthorityStore.ts'
import { AuthorityPolicyConfig } from '../services/AuthorityService.ts'

const MAX_RETAINED_INBOX_EVENTS = 250

/**
 * Stateless per-organization live fan-out entity (ADR 0011 §1).
 *
 * - Addressed by `OrganizationId` (enforces `payload.organizationId === entityId`).
 * - Projects monotonic `inboxVersion`, events, and subscriber revocations
 *   directly from durable `AuthorityStore` (PostgreSQL), surviving DO
 *   hibernation and runner restarts with zero volatile state loss.
 * - Filters every returned event per subscriber using live repository
 *   permissions and actively evicts subscribers on explicit revocation OR
 *   permission TTL expiry / downgrade to `'none'`.
 *
 * @stability unstable
 */
export const OrganizationInboxEntityLive = OrganizationInboxEntity.toLayer(
  Effect.gen(function* () {
    const address = yield* Entity.CurrentAddress
    const store = yield* AuthorityStore
    const policy = yield* AuthorityPolicyConfig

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
          const parsedKey = parseChangeRequestKey(
            envelope.payload.changeRequestKey,
          )
          if (
            Option.isNone(parsedKey) ||
            parsedKey.value.organizationId !==
              envelope.payload.organizationId ||
            parsedKey.value.repositoryNodeId !==
              envelope.payload.repositoryNodeId
          ) {
            yield* recordAuthDenied({
              surface: 'web_inbox',
              reason: 'tenant_mismatch',
            })
            return yield* AuthorizationDeniedError.make({
              reason: 'tenant_mismatch',
              surface: 'web_inbox',
            })
          }
          const nowMs = yield* Clock.currentTimeMillis
          const baseInput = {
            organizationId: envelope.payload.organizationId,
            repositoryNodeId: envelope.payload.repositoryNodeId,
            changeRequestKey: envelope.payload.changeRequestKey,
            decisionVersion: envelope.payload.decisionVersion,
            eventType: envelope.payload.eventType,
            emittedAtMs: nowMs,
          }
          const publishInput = Match.value(
            envelope.payload.attemptGeneration,
          ).pipe(
            Match.when(Match.undefined, () => baseInput),
            Match.orElse((attemptGeneration) => ({
              ...baseInput,
              attemptGeneration,
            })),
          )
          return yield* store.publishInboxEvent(publishInput)
        }).pipe(
          withObservedSpan('OrganizationInboxEntity.PublishDecisionUpdate', {
            organizationId: envelope.payload.organizationId,
            eventType: envelope.payload.eventType,
          }),
        ),

      GetFilteredEvents: (envelope) =>
        Effect.gen(function* () {
          yield* assertEntityOrg(envelope.payload.organizationId)
          const slice = yield* store.getInboxEvents({
            organizationId: envelope.payload.organizationId,
            sinceVersion: envelope.payload.sinceVersion,
            limit: MAX_RETAINED_INBOX_EVENTS,
          })
          const revoked = yield* store.isSubscriberRevoked({
            organizationId: envelope.payload.organizationId,
            actorUserId: envelope.payload.actorUserId,
          })
          if (revoked) {
            return {
              inboxVersion: slice.inboxVersion,
              events: [],
              evicted: true,
            }
          }

          const nowMs = yield* Clock.currentTimeMillis
          const hasFreshAccess = yield* store.hasFreshOrgPermission({
            organizationId: envelope.payload.organizationId,
            userId: envelope.payload.actorUserId,
            nowMs,
            maxAgeMs: policy.livePermissionMaxAgeMs,
          })
          if (!hasFreshAccess) {
            return {
              inboxVersion: slice.inboxVersion,
              events: [],
              evicted: true,
            }
          }

          const permitted: Array<InboxEvent> = []
          const repoCache = new Map<string, boolean>()

          for (const evt of slice.events) {
            const repoKey = String(evt.repositoryNodeId)
            let allowed = repoCache.get(repoKey)
            if (allowed === undefined) {
              const perm = yield* store.checkLiveRepoPermission({
                organizationId: envelope.payload.organizationId,
                repositoryNodeId: evt.repositoryNodeId,
                userId: envelope.payload.actorUserId,
              })
              const checkNowMs = yield* Clock.currentTimeMillis
              const fresh =
                checkNowMs - perm.verifiedAtMs <= policy.livePermissionMaxAgeMs
              allowed = fresh && perm.permission !== 'none'
              repoCache.set(repoKey, allowed)
            }
            if (allowed) {
              permitted.push(evt)
            }
          }

          return {
            inboxVersion: slice.inboxVersion,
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
          const nowMs = yield* Clock.currentTimeMillis
          yield* store.revokeSubscriber({
            organizationId: envelope.payload.organizationId,
            actorUserId: envelope.payload.actorUserId,
            reason: envelope.payload.reason,
            revokedAtMs: nowMs,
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
