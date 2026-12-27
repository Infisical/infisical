import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TMetadataScope, TProjectAuditLogScope } from "@app/domains/platform/audit-log-storage/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import { PamResourcePermissionActions } from "../../../ce/models/permissions/pam-roles";
import type { TPamPermissionService } from "../../../ce/services/pam-permission/service";
import { PamAuditLogAccess } from "../../models/pam-audit-log-access";
import type { TPamAccountStore } from "../dependencies";

// PAM gives no project-wide audit log permission: an actor reads the logs of the folders and accounts it may audit.
// The audit domain calls this scope only for PAM projects.
export class PamAuditLogScopeService implements TProjectAuditLogScope {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly pamPermissionService: TPamPermissionService,
    private readonly pamAccountStore: TPamAccountStore
  ) {}

  // Throws for an actor outside the PAM project.
  async resolveScope({ actor, projectId }: { actor: TActorContext; projectId: string }): Promise<TMetadataScope> {
    const productPermission = await this.projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.PAM
    });
    const { folderIds, accountIds } = await this.pamPermissionService.getResourceIdsWithActions({
      actor,
      projectId,
      actions: { anyOf: [PamResourcePermissionActions.ViewAuditLogs] }
    });
    const accountIdsInFolders = await this.pamAccountStore.listIdsInFolders(folderIds);

    return PamAuditLogAccess.create({
      grantedAccountIds: accountIds,
      folderIds,
      accountIdsInFolders,
      isProductAdmin: productPermission.hasRole({ slug: ProjectMembershipRole.Admin })
    }).toMetadataScope();
  }
}
