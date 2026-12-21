import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  OrgPermission,
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

// Org and project connection permissions name the same actions.
export type TConnectionAction = keyof typeof OrgPermissionAppConnectionActions;

/** Without a connection ID, checks the action on connections in general. */
export const orgConnectionCheck = (action: TConnectionAction, connectionId?: string) => ({
  action: OrgPermissionAppConnectionActions[action],
  subject: OrgPermissionSubjects.AppConnections,
  ...(connectionId ? { fields: { connectionId } } : {})
});

export const projectConnectionCheck = (action: TConnectionAction, connectionId?: string) => ({
  action: ProjectPermissionAppConnectionActions[action],
  subject: ProjectPermissionSub.AppConnections,
  ...(connectionId ? { fields: { connectionId } } : {})
});

/** A project connection answers to its project's permissions, an org connection to its org's. */
export class ConnectionPermissions {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService
  ) {}

  /** Pass `orgPermission` when the caller already loaded the connection's org permission. */
  async assert(
    action: TConnectionAction,
    connection: { id: string; orgId: string; projectId: string | null },
    actor: TActorContext,
    orgPermission?: OrgPermission
  ) {
    if (connection.projectId) {
      const permission = await this.projectPermissionService.getProjectPermission({
        actor,
        projectId: connection.projectId
      });
      permission.assert(projectConnectionCheck(action, connection.id));
      return;
    }

    const permission =
      orgPermission ?? (await this.orgPermissionService.getOrgPermission({ actor, orgId: connection.orgId }));
    permission.assert(orgConnectionCheck(action, connection.id));
  }
}
