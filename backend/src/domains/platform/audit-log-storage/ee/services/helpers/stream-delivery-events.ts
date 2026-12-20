import { z } from "zod";

// Frozen: stored alert rules match on these, and old pods emit them during a rolling deploy.
export const AUDIT_LOG_STREAM_RESOURCE_TYPE = "audit-log.stream";
export const AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT = "audit-log.stream.delivery-failed";

// The event outbox refuses payloads over 16KB, and delivery errors are short network messages, so this only guards a
// pathological one from failing the emit.
export const MAX_DELIVERY_ERROR_LENGTH = 500;

export const AuditLogStreamDeliveryFailedPayloadSchema = z.object({
  provider: z.string(),
  errorMessage: z.string(),
  droppedCount: z.number().int().positive(),
  failingSince: z.coerce.date()
});

export type TAuditLogStreamDeliveryFailedPayload = {
  orgId: string;
  projectId: null;
  resourceType: typeof AUDIT_LOG_STREAM_RESOURCE_TYPE;
  resourceId: null;
  targetIds: string[];
  provider: string;
  errorMessage: string;
  droppedCount: number;
  failingSince: string;
};

export const toDeliveryFailedPayload = ({
  orgId,
  streamId,
  provider,
  errorMessage,
  droppedCount,
  failingSince
}: {
  orgId: string;
  streamId: string;
  provider: string | null;
  errorMessage: string;
  droppedCount: number;
  failingSince: Date;
}): TAuditLogStreamDeliveryFailedPayload => ({
  orgId,
  projectId: null,
  resourceType: AUDIT_LOG_STREAM_RESOURCE_TYPE,
  resourceId: null,
  targetIds: [streamId],
  provider: provider ?? "unknown",
  errorMessage,
  droppedCount,
  failingSince: failingSince.toISOString()
});
