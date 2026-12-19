import { FastifyRequest } from "fastify";

import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import { UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { TAgentVaultActorPostHogEvent, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

// this is a unique id for sending posthog event
export const getTelemetryDistinctId = (req: FastifyRequest) => {
  if (req.auth.actorType === ActorType.USER) {
    return req.auth.user.username;
  }
  if (req.auth.actorType === ActorType.IDENTITY) {
    return `identity-${req.auth.identityId}`;
  }
  if (req.auth.actorType === ActorType.SERVICE) {
    return req.auth.serviceToken.createdByEmail || `service-token-null-creator-${req.auth.serviceTokenId}`; // when user gets removed from system
  }
  return "unknown-auth-data";
};

type TAgentVaultEventInput<T extends TAgentVaultActorPostHogEvent = TAgentVaultActorPostHogEvent> = T extends {
  event: infer E;
  properties: infer P;
}
  ? { event: E; properties: Omit<P, "orgId" | "channel" | "actorType"> }
  : never;

export const emitAgentVaultTelemetry = (
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">,
  req: FastifyRequest & { actor: { orgId: string; type: ActorType } },
  event: TAgentVaultEventInput
) => {
  const payload = {
    event: event.event,
    distinctId: getTelemetryDistinctId(req),
    organizationId: req.actor.orgId,
    properties: {
      ...event.properties,
      orgId: req.actor.orgId,
      channel: req.auditLogInfo.userAgentType ?? UserAgentType.OTHER,
      actorType: req.actor.type
    }
  } as TPostHogEvent;

  void telemetryService.sendPostHogEvents(payload).catch(() => {});
};

// Takes a getter: services aren't readable while routes register, only once a request runs.
export const domainTelemetryRecorder = (
  getTelemetryService: () => Pick<TTelemetryServiceFactory, "sendPostHogEvents">
): TTelemetryRecorder => ({
  record: (req, { event, organizationId, properties, dedup }) => {
    const distinctId = getTelemetryDistinctId(req);
    void getTelemetryService()
      .sendPostHogEvents({
        event,
        distinctId,
        organizationId,
        properties,
        ...(dedup ? { dedup: { key: dedup.key(distinctId), ttlSeconds: dedup.ttlSeconds } } : {})
      } as TPostHogEvent)
      .catch(() => {});
  }
});
