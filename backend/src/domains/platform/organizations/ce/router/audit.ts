import type { FastifyRequest } from "fastify";

import type { EventType, TAuditLogEvent, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

export type TOrganizationsAuditEntry = {
  type: EventType;
  metadata: Record<string, unknown>;
};

export type TOrganizationsAuditLog = {
  // Records the event for the request's actor, in the request's org. A failure is logged, never thrown.
  record(req: FastifyRequest, entry: TOrganizationsAuditEntry): Promise<void>;
};

// The routes record through the Audit Log domain's recorder, on the request's actor context.
export const organizationsAuditLog = (auditLogRecorderService: TAuditLogRecorderService): TOrganizationsAuditLog => ({
  record: (req, { type, metadata }) =>
    auditLogRecorderService.record(req.actor, { event: { type, metadata } as TAuditLogEvent })
});
