import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
  type TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

import type { TMetadataScope, TProjectAuditLogView } from "../../../ce/services/dependencies";

// For every project type without its own view: an actor who may read the project's audit logs reads all of them.
export class StandardProjectAuditLogView implements TProjectAuditLogView {
  constructor(private readonly projectPermissionService: TProjectPermissionService) {}

  async resolveScope({
    actor,
    projectId
  }: {
    actor: TActorContext;
    projectId: string;
  }): Promise<TMetadataScope | null> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs });
    return null;
  }
}
