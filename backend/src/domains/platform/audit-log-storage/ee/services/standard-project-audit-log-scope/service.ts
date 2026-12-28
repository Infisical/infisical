import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  ProjectPermissionAuditLogsActions,
  type TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

import type { TMetadataScope, TProjectAuditLogScope } from "../../../ce/services/dependencies";
import { assertProjectAuditLogPermission } from "../helpers/audit-log-access";

// For every project type without its own scope: an actor who may read the project's audit logs reads all of them.
export class StandardProjectAuditLogScopeService implements TProjectAuditLogScope {
  constructor(private readonly projectPermissionService: TProjectPermissionService) {}

  async resolveScope({
    actor,
    projectId
  }: {
    actor: TActorContext;
    projectId: string;
  }): Promise<TMetadataScope | null> {
    await assertProjectAuditLogPermission(
      this.projectPermissionService,
      actor,
      projectId,
      ProjectPermissionAuditLogsActions.Read
    );
    return null;
  }
}
