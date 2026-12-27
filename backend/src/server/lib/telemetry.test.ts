import type { FastifyRequest } from "fastify";

import { ActorType } from "@app/lib/auth/actor-types";

import { domainTelemetryRecorder } from "./telemetry";

const identityRequest = { auth: { actorType: ActorType.IDENTITY, identityId: "id-1" } } as unknown as FastifyRequest;

describe("domainTelemetryRecorder", () => {
  test("should key a deduplicated event by the request's distinct id", async () => {
    // Setup
    const sendPostHogEvents = vi.fn().mockResolvedValue(undefined);
    const recorder = domainTelemetryRecorder(() => ({ sendPostHogEvents }));

    // Action
    recorder.record(identityRequest, {
      event: "event" as never,
      organizationId: "org",
      properties: {},
      dedup: { key: (distinctId) => `seen:${distinctId}`, ttlSeconds: 60 }
    });

    // Assert
    expect(sendPostHogEvents).toHaveBeenCalledWith(
      expect.objectContaining({ distinctId: "identity-id-1", dedup: { key: "seen:identity-id-1", ttlSeconds: 60 } })
    );
  });

  test("should send no dedup for an event without one", async () => {
    // Setup
    const sendPostHogEvents = vi.fn().mockResolvedValue(undefined);
    const recorder = domainTelemetryRecorder(() => ({ sendPostHogEvents }));

    // Action
    recorder.record(identityRequest, { event: "event" as never, organizationId: "org", properties: {} });

    // Assert
    expect(sendPostHogEvents.mock.calls[0][0]).not.toHaveProperty("dedup");
  });
});
