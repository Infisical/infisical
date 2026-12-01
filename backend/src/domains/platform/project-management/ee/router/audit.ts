import type { FastifyRequest } from "fastify";

import type { EventType, TAuditLogEvent, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

export type TProjectsEeAuditEntry = {
  type: EventType;
  projectId?: string;
  metadata: Record<string, unknown>;
};

export type TProjectsEeAuditLog = {
  // Records the event for the request's actor, on the project when given. A failure is logged, never thrown.
  record(req: FastifyRequest, entry: TProjectsEeAuditEntry): Promise<void>;
};

// The routes record through the Audit Log domain's recorder, on the request's actor context.
export const projectsEeAuditLog = (auditLogRecorderService: TAuditLogRecorderService): TProjectsEeAuditLog => ({
  record: (req, { type, metadata, projectId }) =>
    auditLogRecorderService.record(req.actor, { event: { type, metadata } as TAuditLogEvent, projectId })
});

// Product analytics the routes send, mapped onto the telemetry catalog at the mount site like the audit events.
export enum ProjectsEeTelemetryEvent {
  ProjectTemplateCreated = "Project Template Created",
  ProjectTemplateUpdated = "Project Template Updated",
  ProjectTemplateDeleted = "Project Template Deleted",
  CustomRoleCreated = "Custom Role Created",
  CustomRoleUpdated = "Custom Role Updated",
  CustomRoleDeleted = "Custom Role Deleted"
}

export type TProjectsEeTelemetry = {
  // Fire and forget: a failure to send never fails the request.
  record(
    req: FastifyRequest,
    entry: { event: ProjectsEeTelemetryEvent; organizationId: string; properties: Record<string, unknown> }
  ): void;
};
