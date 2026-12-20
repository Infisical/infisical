import type { TActorContext } from "@app/domains/lib/actor-context";
import { PlanFeature, type TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  type OrgPermissionAuditLogsActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  type ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
  type TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

export const assertOrgAuditLogPermission = async (
  orgPermissionService: TOrgPermissionService,
  actor: TActorContext,
  action: OrgPermissionAuditLogsActions
): Promise<void> => {
  const permission = await orgPermissionService.getOrgPermission({ actor });
  permission.assert({ action, subject: OrgPermissionSubjects.AuditLogs });
};

export const assertProjectAuditLogPermission = async (
  projectPermissionService: TProjectPermissionService,
  actor: TActorContext,
  projectId: string,
  action: ProjectPermissionAuditLogsActions
): Promise<void> => {
  const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
  permission.assert({ action, subject: ProjectPermissionSub.AuditLogs });
};

export const assertPlanIncludesAuditLogs = async (
  licenseService: TLicenseService,
  orgId: string,
  refusal: string
): Promise<void> => {
  const plan = await licenseService.getPlan(orgId);
  plan.assert(PlanFeature.AuditLogs, refusal);
};
