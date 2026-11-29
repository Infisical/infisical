import type { FastifyRequest } from "fastify";

import {
  ProjectsEeAuditEvent,
  ProjectsEeTelemetryEvent,
  registerProjectKmsRouter,
  registerProjectTemplateRouter,
  registerUserProjectPrivilegeRouter,
  TDomains,
  TProjectsEeAuditLog,
  TProjectsEeTelemetry
} from "@app/domains/domains";
import { registerIdentityProjectAdditionalPrivilegeRouter } from "@app/ee/routes/v1/identity-project-additional-privilege-router";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { PostHogEventTypes, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

const PROJECTS_EE_AUDIT_EVENTS: Record<ProjectsEeAuditEvent, EventType> = {
  [ProjectsEeAuditEvent.UpdateProjectKms]: EventType.UPDATE_PROJECT_KMS,
  [ProjectsEeAuditEvent.GetProjectKmsBackup]: EventType.GET_PROJECT_KMS_BACKUP,
  [ProjectsEeAuditEvent.LoadProjectKmsBackup]: EventType.LOAD_PROJECT_KMS_BACKUP,
  [ProjectsEeAuditEvent.GetProjectTemplates]: EventType.GET_PROJECT_TEMPLATES,
  [ProjectsEeAuditEvent.GetProjectTemplate]: EventType.GET_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.CreateProjectTemplate]: EventType.CREATE_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.UpdateProjectTemplate]: EventType.UPDATE_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.DeleteProjectTemplate]: EventType.DELETE_PROJECT_TEMPLATE
};

const PROJECTS_EE_TELEMETRY_EVENTS: Record<ProjectsEeTelemetryEvent, PostHogEventTypes> = {
  [ProjectsEeTelemetryEvent.ProjectTemplateCreated]: PostHogEventTypes.ProjectTemplateCreated,
  [ProjectsEeTelemetryEvent.ProjectTemplateUpdated]: PostHogEventTypes.ProjectTemplateUpdated,
  [ProjectsEeTelemetryEvent.ProjectTemplateDeleted]: PostHogEventTypes.ProjectTemplateDeleted
};

// Mounts Projects' EE routers under /api/v1, mapping their audit and telemetry events onto the catalogs.
export const registerProjectsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const auditLog: TProjectsEeAuditLog = {
    record: (req: FastifyRequest, { type, metadata, projectId }) =>
      server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        ...(projectId ? { projectId } : { orgId: req.actor.orgId }),
        event: { type: PROJECTS_EE_AUDIT_EVENTS[type], metadata }
      } as Parameters<typeof server.services.auditLog.createAuditLog>[0])
  };
  const telemetry: TProjectsEeTelemetry = {
    record: (req, { event, organizationId, properties }) => {
      void server.services.telemetry
        .sendPostHogEvents({
          event: PROJECTS_EE_TELEMETRY_EVENTS[event],
          distinctId: getTelemetryDistinctId(req),
          organizationId,
          properties
        } as TPostHogEvent)
        .catch(() => {});
    }
  };

  await server.register(registerProjectKmsRouter, {
    prefix: "/projects",
    projectEncryptionService: domains.projectsEe.projectEncryptionService,
    auditLog
  });
  await server.register(registerProjectTemplateRouter, {
    prefix: "/project-templates",
    projectTemplateService: domains.projectsEe.projectTemplateService,
    auditLog,
    telemetry
  });
  const { projectPrivilegeService } = domains.projectsEe;
  await server.register(registerUserProjectPrivilegeRouter, {
    prefix: "/user-project-additional-privilege",
    projectPrivilegeService
  });
  await server.register(registerIdentityProjectAdditionalPrivilegeRouter, {
    prefix: "/additional-privilege/identity",
    projectPrivilegeService
  });
};
