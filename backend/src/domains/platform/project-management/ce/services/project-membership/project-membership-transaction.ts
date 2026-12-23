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

export type TProjectScope = { scope: AccessScope.Project; orgId: string; projectId: string };

export type TProjectMemberAddition = {
  scope: TProjectScope;
  // Exactly the members authorizeAdd checked.
  members: Actor[];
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

export type TProjectMembersRemoval = {
  scope: TProjectScope;
  membershipIds: string[];
  retainAdmin?: TRetainRole;
};

export type TProjectMembershipTransaction = {
  // Rechecks active org access for users and identities under the org-access locks.
  addMembers(input: { addition: TProjectMemberAddition; ifAlreadyMember: "skip" | "refuse" }): Promise<Membership[]>;
  applyChange(change: TProjectMemberChange): Promise<Membership>;
  // Also removes the membership's privileges in the project. Empty when the row was already gone.
  removeMembers(input: {
    scope: TProjectScope;
    membershipIds: string[];
    retainAdmin?: TRetainRole;
  }): Promise<Membership[]>;
};

export class ProjectMembershipTransaction implements TProjectMembershipTransaction {
  constructor(
    private readonly membershipService: TMembershipService,
    private readonly tx: TTransaction
  ) {}

  async addMembers({
    addition: { scope, members, rootOrgId, roles, customRoleIds },
    ifAlreadyMember
  }: {
    addition: TProjectMemberAddition;
    ifAlreadyMember: "skip" | "refuse";
  }): Promise<Membership[]> {
    const { added } = await this.membershipService.within(this.tx).addMembers({
      scope,
      actors: members,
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
}
