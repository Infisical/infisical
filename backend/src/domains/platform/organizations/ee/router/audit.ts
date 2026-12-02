import type { FastifyRequest } from "fastify";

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
