import type { FastifyRequest } from "fastify";

// The audit events Organizations' EE routes record. The values are the audit catalog's event types, which customer
// SIEMs key on, so they never change; the mount site maps each one onto the catalog and fails to compile when one is
// missing.
export enum OrganizationsEeAuditEvent {
  CreateEmailDomain = "create-email-domain",
  VerifyEmailDomain = "verify-email-domain",
  DeleteEmailDomain = "delete-email-domain",
  CreateOrgRole = "create-org-role",
  UpdateOrgRole = "update-org-role",
  DeleteOrgRole = "delete-org-role",
  CreateGroup = "create-group",
  UpdateGroup = "update-group",
  UpdateSubOrganization = "update-sub-organization",
  JoinSubOrganization = "join-sub-organization"
}

export type TOrganizationsEeAuditEntry = {
  type: OrganizationsEeAuditEvent;
  metadata: Record<string, unknown>;
};

export type TOrganizationsEeAuditLog = {
  // Records the event for the request's actor, in the request's org.
  record(req: FastifyRequest, entry: TOrganizationsEeAuditEntry): Promise<void>;
};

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
