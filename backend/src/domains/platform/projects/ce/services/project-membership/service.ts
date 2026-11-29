import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorRef, Membership, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { TOrgProjectPage, TProjectsStores, TProjectStore } from "../dependencies";

export type TGrantAdminAccessResult = {
  project: Pick<TProjects, "id" | "name" | "orgId">;
  membership: Membership;
  // False when the org admin already had a membership, whose roles were replaced by admin.
  isNewMember: boolean;
};

// Project memberships, managed by Projects for every actor kind.
export type TProjectMembershipService = {
  // Every live project of the org, for an org admin who may not be a member of them.
  listOrgProjects(input: {
    actor: TActorContext;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<TOrgProjectPage>;
  // An org admin makes themself the project's admin. Telling the project's other admins is the caller's, after
  // this returns and only when isNewMember is true.
  grantAdminAccessAsOrgAdmin(input: { actor: TActorContext; projectId: string }): Promise<TGrantAdminAccessResult>;
};

export class ProjectMembershipService implements TProjectMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly projectStore: TProjectStore,
    private readonly transactionRunner: TTransactionRunner<TProjectsStores>
  ) {}

  async listOrgProjects({
    actor,
    ...page
  }: {
    actor: TActorContext;
    search?: string;
    limit?: number;
    offset?: number;
  }) {
    await this.assertCanAccessAllProjects(actor);
    return this.projectStore.listOrgProjects(actor.org.id, page);
  }

  async grantAdminAccessAsOrgAdmin({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    await this.assertCanAccessAllProjects(actor);
    const project = await this.projectStore.findById(projectId);
    if (!project || project.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    }
    const scope = { scope: AccessScope.Project as const, orgId: project.orgId, projectId };
    const self = ActorRef.user(actor.principal.id);
    const roles = [{ role: ProjectMembershipRole.Admin, isTemporary: false }];

    // Reads in the transaction, so a membership written moments ago (PAM's bootstrap) is seen.
    const { membership, isNewMember } = await this.transactionRunner.run(async ({ tx }) => {
      const memberships = this.membershipService.within(tx);
      await memberships.assertActiveOrgAccess({ scope, actors: [self], rootOrgId: actor.org.rootOrgId });

      const existing = await memberships.findMember(scope, self);
      if (existing) {
        await memberships.changeMembership({ membershipId: existing.id, roles: { roles, customRoleIds: new Map() } });
        return { membership: existing, isNewMember: false };
      }
      const { added } = await memberships.addMembers({ scope, actors: [self], roles, customRoleIds: new Map() });
      return { membership: added[0], isNewMember: true };
    });

    return { project: { id: project.id, name: project.name, orgId: project.orgId }, membership, isNewMember };
  }

  private async assertCanAccessAllProjects(actor: TActorContext) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionAdminConsoleAction.AccessAllProjects,
      subject: OrgPermissionSubjects.AdminConsole
    });
  }
}
