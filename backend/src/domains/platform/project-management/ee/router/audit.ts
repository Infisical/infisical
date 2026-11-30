import type { FastifyRequest } from "fastify";

// The audit events Projects' EE routes record. The values are the audit catalog's event types, which customer SIEMs
// key on, so they never change; the mount site maps each one onto the catalog and fails to compile when one is missing.
export enum ProjectsEeAuditEvent {
  UpdateProjectKms = "update-project-kms",
  GetProjectKmsBackup = "get-project-kms-backup",
  LoadProjectKmsBackup = "load-project-kms-backup",
  GetProjectTemplates = "get-project-templates",
  GetProjectTemplate = "get-project-template",
  CreateProjectTemplate = "create-project-template",
  UpdateProjectTemplate = "update-project-template",
  DeleteProjectTemplate = "delete-project-template",
  CreateProjectRole = "create-project-role",
  UpdateProjectRole = "update-project-role",
  DeleteProjectRole = "delete-project-role"
}

export type TProjectsEeAuditEntry = {
  type: ProjectsEeAuditEvent;
  metadata: Record<string, unknown>;
  // Set for an event about one project; otherwise the event belongs to the request's org.
  projectId?: string;
  // Recorded beside projectId for the events that have always carried both.
  orgId?: string;
};

export type TProjectsEeAuditLog = {
  record(req: FastifyRequest, entry: TProjectsEeAuditEntry): Promise<void>;
};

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
