import type { FastifyRequest } from "fastify";

import type { PostHogEventTypes } from "@app/lib/telemetry/posthog-event-types";

export { PostHogEventTypes } from "@app/lib/telemetry/posthog-event-types";

export type TTelemetryEntry = {
  event: PostHogEventTypes;
  organizationId: string;
  properties: Record<string, unknown>;
};

// Fire and forget: a failed send never fails the request.
export type TTelemetryRecorder = {
  record(req: FastifyRequest, entry: TTelemetryEntry): void;
};
