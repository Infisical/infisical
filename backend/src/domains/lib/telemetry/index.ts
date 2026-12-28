import type { FastifyRequest } from "fastify";

import type { PostHogEventTypes } from "@app/lib/telemetry/posthog-event-types";

export { PostHogEventTypes } from "@app/lib/telemetry/posthog-event-types";

export type TTelemetryEntry = {
  event: PostHogEventTypes;
  organizationId: string;
  properties: Record<string, unknown>;
  // Sends at most one event per key within the window, for events a page fires on every poll.
  dedup?: { key: (distinctId: string) => string; ttlSeconds: number };
};

// Fire and forget: a failed send never fails the request.
export type TTelemetryRecorder = {
  record(req: FastifyRequest, entry: TTelemetryEntry): void;
};
