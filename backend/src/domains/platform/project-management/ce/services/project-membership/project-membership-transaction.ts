import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TTransaction } from "@app/domains/lib/transactions";
import {
  Membership,
  TCustomRoleIds,
  TMembershipService,
  TRetainRole,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";

import { ProjectMemberRules } from "../../models/project-member-rules";

export type TProjectScope = { scope: AccessScope.Project; orgId: string; projectId: string };

// An authorized addition, written in the caller's transaction (TProjectMembershipTransaction.addMembers).
export type TProjectMemberAddition = {
  scope: TProjectScope;
  rootOrgId: string;
  roles: TRoleInput[];
  customRoleIds: TCustomRoleIds;
};

export type TProjectMemberChange = {
  membershipId: string;
  roles: { roles: TRoleInput[]; customRoleIds: TCustomRoleIds };
  isActive?: boolean;
  retainAdmin?: TRetainRole;
};

export type TProjectMemberRemoval = {
  scope: TProjectScope;
  membershipId: string;
  retainAdmin?: TRetainRole;
};

export type TProjectMembershipTransaction = {
  // Users and identities must still hold active org access, checked under the org-access locks.
  addMembers(input: {
    addition: TProjectMemberAddition;
    actors: Actor[];
    ifAlreadyMember: "skip" | "refuse";
  }): Promise<Membership[]>;
  applyChange(change: TProjectMemberChange): Promise<Membership>;
  // Takes the membership's privileges in the project with it. Returns nothing when the row was already gone.
  removeMembers(input: {
    scope: TProjectScope;
    membershipIds: string[];
    retainAdmin?: TRetainRole;
  }): Promise<Membership[]>;
  // The rule a removal or change must keep for this project, for a caller that removes without authorizing here.
  retainAdminFor(projectId: string): Promise<TRetainRole | undefined>;
};

export class ProjectMembershipTransaction implements TProjectMembershipTransaction {
  constructor(
    private readonly membershipService: TMembershipService,
    private readonly projectsService: TProjectsService,
    private readonly tx: TTransaction
  ) {}

  async addMembers({
    addition: { scope, rootOrgId, roles, customRoleIds },
    actors,
    ifAlreadyMember
  }: {
    addition: TProjectMemberAddition;
    actors: Actor[];
    ifAlreadyMember: "skip" | "refuse";
  }): Promise<Membership[]> {
    const { added } = await this.membershipService.within(this.tx).addMembers({
      scope,
      actors,
      roles,
      customRoleIds,
      ifAlreadyMember,
      parentAccess: { rootOrgId }
    });
    return added;
  }

  async applyChange({ membershipId, roles, isActive, retainAdmin }: TProjectMemberChange): Promise<Membership> {
    const { membership } = await this.membershipService.within(this.tx).changeMembership({
      membershipId,
      roles,
      isActive,
      mustRetainRole: retainAdmin
    });
    return membership;
  }

  async removeMembers({
    scope,
    membershipIds,
    retainAdmin
  }: {
    scope: TProjectScope;
    membershipIds: string[];
    retainAdmin?: TRetainRole;
  }): Promise<Membership[]> {
    const { removed } = await this.membershipService
      .within(this.tx)
      .removeMembers({ scope, membershipIds, mustRetainRole: retainAdmin });
    return removed;
  }

  async retainAdminFor(projectId: string): Promise<TRetainRole | undefined> {
    const project = await this.projectsService.within(this.tx).findProject(projectId);
    return project ? ProjectMemberRules.retainAdminIn(project) : undefined;
  }
}
