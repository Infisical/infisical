import { requestContext } from "@fastify/request-context";

import type { TProjectAccessListener } from "@app/domains/platform/projects/ce/module";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";

// Recorded on every project access resolution, nested resource checks included, so a refusal thrown later still
// names its project (audit log, permission-denied hook, error handler, API metrics).
export const recordProjectAccess: TProjectAccessListener = ({ project, grants }) => {
  requestContext.set(RequestContextKey.ProjectDetails, { id: project.id, name: project.name, slug: project.slug });
  requestContext.set(RequestContextKey.ProjectAuditConfigs, {
    ...requestContext.get(RequestContextKey.ProjectAuditConfigs),
    [project.id]: { orgId: project.orgId, name: project.name, retentionDays: project.auditLogsRetentionDays }
  });
  requestContext.set(RequestContextKey.IdentityPermissionMetadata, { metadata: grants.attributeMap() });
};

// The audit configuration of a project this request already resolved access to; undefined outside a request or for a
// project it didn't resolve.
export const findAccessedProjectAuditConfig = (projectId: string) =>
  requestContext.get(RequestContextKey.ProjectAuditConfigs)?.[projectId];
