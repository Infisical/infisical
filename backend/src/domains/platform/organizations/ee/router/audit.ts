import type { FastifyRequest } from "fastify";

import type { EventType, TAuditLogEvent, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

export type TOrganizationsEeAuditEntry = {
  type: EventType;
  metadata: Record<string, unknown>;
};

export type TOrganizationsEeAuditLog = {
  // Records the event for the request's actor, in the request's org. A failure is logged, never thrown.
  record(req: FastifyRequest, entry: TOrganizationsEeAuditEntry): Promise<void>;
};

// The routes record through the Audit Log domain's recorder, on the request's actor context.
export const organizationsEeAuditLog = (
  auditLogRecorderService: TAuditLogRecorderService
): TOrganizationsEeAuditLog => ({
  record: (req, { type, metadata }) =>
    auditLogRecorderService.record(req.actor, { event: { type, metadata } as TAuditLogEvent })
});

// Product analytics the routes send, mapped onto the telemetry catalog at the mount site like the audit events.
export enum OrganizationsEeTelemetryEvent {
  EmailDomainCreated = "Email Domain Created",
  EmailDomainVerified = "Email Domain Verified",
  EmailDomainDeleted = "Email Domain Deleted",
  CustomRoleCreated = "Custom Role Created",
  CustomRoleUpdated = "Custom Role Updated",
  CustomRoleDeleted = "Custom Role Deleted",
  GroupCreated = "Group Created",
  GroupUpdated = "Group Updated"
}

export type TOrganizationsEeTelemetry = {
  // Fire and forget: a failure to send never fails the request.
  record(
    req: FastifyRequest,
    entry: { event: OrganizationsEeTelemetryEvent; organizationId: string; properties: Record<string, unknown> }
  ): void;
};
