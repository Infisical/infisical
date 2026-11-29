import type { FastifyRequest } from "fastify";

// The audit events Projects' routes record. The values are the audit catalog's event types, which customer SIEMs key
// on, so they never change; the mount site maps each one onto the catalog and fails to compile when one is missing.
export enum ProjectsAuditEvent {
  OrgAdminAccessProject = "org-admin-accessed-project"
}

export type TProjectsAuditEntry = {
  type: ProjectsAuditEvent;
  projectId: string;
  metadata: Record<string, unknown>;
};

export type TProjectsAuditLog = {
  // Records the event for the request's actor, on the project.
  record(req: FastifyRequest, entry: TProjectsAuditEntry): Promise<void>;
};
