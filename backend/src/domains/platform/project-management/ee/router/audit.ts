import type { FastifyRequest } from "fastify";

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
