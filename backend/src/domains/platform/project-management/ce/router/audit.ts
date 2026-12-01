import type { FastifyRequest } from "fastify";

import type { EventType, TAuditLogEvent, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

export type TProjectsAuditEntry = {
  type: EventType;
  projectId?: string;
  metadata: Record<string, unknown>;
};

export type TProjectsAuditLog = {
  // Records the event for the request's actor, on the project when given. A failure is logged, never thrown.
  record(req: FastifyRequest, entry: TProjectsAuditEntry): Promise<void>;
};

// The routes record through the Audit Log domain's recorder, on the request's actor context.
export const projectsAuditLog = (auditLogRecorderService: TAuditLogRecorderService): TProjectsAuditLog => ({
  record: (req, { type, metadata, projectId }) =>
    auditLogRecorderService.record(req.actor, { event: { type, metadata } as TAuditLogEvent, projectId })
});
