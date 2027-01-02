import type { FastifyRequest } from "fastify";

import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TTelemetryEntry = {
  event: TelemetryEventType;
  organizationId: string;
  properties: Record<string, unknown>;
  // Sends at most one event per key within the window, for events a page fires on every poll.
  dedup?: { key: (distinctId: string) => string; ttlSeconds: number };
};

// Fire and forget: a failed send never fails the request.
export type TTelemetryRecorder = {
  record(req: FastifyRequest, entry: TTelemetryEntry): void;
};
