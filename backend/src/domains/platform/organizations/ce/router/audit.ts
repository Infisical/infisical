import type { FastifyRequest } from "fastify";

// The audit events Organizations' routes record. The values are the audit catalog's event types, which customer SIEMs
// key on, so they never change; the mount site maps each one onto the catalog and fails to compile when one is missing.
export enum OrganizationsAuditEvent {
  LinkGroupToSubOrg = "link-group-to-sub-org",
  UpdateGroupOrgMembership = "update-group-org-membership"
}

export type TOrganizationsAuditEntry = {
  type: OrganizationsAuditEvent;
  metadata: Record<string, unknown>;
};

export type TOrganizationsAuditLog = {
  // Records the event for the request's actor, in the request's org.
  record(req: FastifyRequest, entry: TOrganizationsAuditEntry): Promise<void>;
};
