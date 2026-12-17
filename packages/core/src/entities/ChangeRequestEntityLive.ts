import { Entity } from 'effect/cluster'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import {
  ChangeRequestEntity,
  OrganizationInboxEntity,
} from '@patchplane/contracts/cluster'
import type { InboxEventType } from '@patchplane/domain/authority'
import {
  makeChangeRequestKey,
  parseChangeRequestKey,
} from '@patchplane/domain/ids'
import { withObservedSpan } from '@patchplane/observability/Observability'
import { AuthorityService } from '../services/AuthorityService.ts'

/**
 * Vendor-agnostic `ChangeRequestEntity` cluster implementation (ADR 0011 §1).
 * Sole authoritative command path across Web Inbox, GitHub, CLI, and MCP.
 * Runs identically on Cloudflare Durable Objects (`AlchemyCloudflareCluster`),
 * self-hosted Postgres runners, and `TestRunner`.
 *
 * @stability unstable
 */
export const ChangeRequestEntityLive = ChangeRequestEntity.toLayer(
  Effect.gen(function* () {
    const address = yield* Entity.CurrentAddress
    const authority = yield* AuthorityService
    const inboxClient = yield* OrganizationInboxEntity.client

    const notifyInbox = (input: {
      readonly decisionVersion: number
      readonly attemptGeneration?: number
      readonly eventType: InboxEventType
    }) =>
      Effect.gen(function* () {
        const parsed = parseChangeRequestKey(address.entityId)
        if (Option.isNone(parsed)) {
          return
        }
        const parts = parsed.value
        const changeRequestKey = makeChangeRequestKey(parts)
        const orgClient = inboxClient(parts.organizationId)
        const basePayload = {
          organizationId: parts.organizationId,
          repositoryNodeId: parts.repositoryNodeId,
          changeRequestKey,
          decisionVersion: input.decisionVersion,
          eventType: input.eventType,
        }
        const payload = Match.value(input.attemptGeneration).pipe(
          Match.when(Match.undefined, () => basePayload),
          Match.orElse((attemptGeneration) => ({
            ...basePayload,
            attemptGeneration,
          })),
        )
        yield* orgClient.PublishDecisionUpdate(payload).pipe(
          Effect.catch((error) =>
            Effect.logWarning('inbox_fanout_failed').pipe(
              Effect.annotateLogs({
                organizationId: parts.organizationId,
                eventType: input.eventType,
                errorTag: error._tag,
              }),
            ),
          ),
        )
      })

    return ChangeRequestEntity.of({
      ExecuteCommand: (envelope) =>
        Effect.gen(function* () {
          const result = yield* authority
            .executeCommand({
              entityKey: address.entityId,
              organizationId: envelope.payload.organizationId,
              commandId: envelope.payload.commandId,
            })
            .pipe(
              withObservedSpan('ChangeRequestEntity.ExecuteCommand', {
                organizationId: envelope.payload.organizationId,
                commandId: envelope.payload.commandId,
              }),
            )

          const eventType: InboxEventType = Match.value(result.status).pipe(
            Match.when('pending_webauthn', () => 'decision_pending' as const),
            Match.orElse(() => 'decision_committed' as const),
          )
          yield* notifyInbox({
            decisionVersion: result.decisionVersion,
            eventType,
          })
          return result
        }),

      ConfirmHumanAttestedDecision: (envelope) =>
        Effect.gen(function* () {
          const result = yield* authority
            .confirmHumanAttestedDecision({
              entityKey: address.entityId,
              organizationId: envelope.payload.organizationId,
              commandId: envelope.payload.commandId,
              confirmingUserId: envelope.payload.confirmingUserId,
              webauthnChallengeId: envelope.payload.webauthnChallengeId,
            })
            .pipe(
              withObservedSpan(
                'ChangeRequestEntity.ConfirmHumanAttestedDecision',
                {
                  organizationId: envelope.payload.organizationId,
                  commandId: envelope.payload.commandId,
                },
              ),
            )

          yield* notifyInbox({
            decisionVersion: result.decisionVersion,
            eventType: 'decision_committed',
          })
          return result
        }),

      StartVerificationAttempt: (envelope) =>
        Effect.gen(function* () {
          const claimed = yield* authority
            .startVerificationAttempt({
              entityKey: address.entityId,
              organizationId: envelope.payload.organizationId,
              commandId: envelope.payload.commandId,
              attemptId: envelope.payload.attemptId,
              headSha: envelope.payload.headSha,
              tarballSha256: envelope.payload.tarballSha256,
            })
            .pipe(
              withObservedSpan('ChangeRequestEntity.StartVerificationAttempt', {
                organizationId: envelope.payload.organizationId,
                attemptId: envelope.payload.attemptId,
              }),
            )

          yield* notifyInbox({
            decisionVersion: claimed.decisionVersion,
            attemptGeneration: claimed.attempt.generation,
            eventType: 'attempt_started',
          })
          return {
            attemptId: claimed.attempt.attemptId,
            generation: claimed.attempt.generation,
            status: claimed.attempt.status,
          }
        }),

      GetSnapshot: (envelope) =>
        authority
          .getSnapshot({
            entityKey: address.entityId,
            organizationId: envelope.payload.organizationId,
            actorUserId: envelope.payload.actorUserId,
            surface: envelope.payload.surface,
          })
          .pipe(
            withObservedSpan('ChangeRequestEntity.GetSnapshot', {
              organizationId: envelope.payload.organizationId,
            }),
          ),
    })
  }),
)
