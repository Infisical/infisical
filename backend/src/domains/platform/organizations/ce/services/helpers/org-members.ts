import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import {
  TMembershipPlanFlags,
  TMembershipRecord,
  TMembershipsTransaction,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

import { OrgRoles } from "../../models/org-roles";

// The actor owner's own check. Runs at a fixed point to keep refusal order. Its error reaches the caller as is.
export type TActorCheck = () => void | Promise<void>;

// Apply with within(tx).applyChange.
export type TOrgMemberChange = {
  orgId: string;
  membershipId: string;
  actor: Actor;
  roles?: { roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> };
  isActive?: boolean;
  attributes?: { key: string; value: string }[];
  mustRetainAdmin: boolean;
};

export type TOrgMemberAddition = {
  orgId: string;
  actor: Actor;
  roles: TRoleInput[];
  customRoleIds: ReadonlyMap<string, string>;
  // Users only: Invited or Accepted, and the address the invite went to.
  status?: OrgMembershipStatus;
  inviteEmail?: string;
};

// The writes every kind of org member shares, on the caller's transaction.
export type TOrgMemberWrites = {
  // Refuses an actor that is already a member.
  addMember(addition: TOrgMemberAddition): Promise<TMembershipRecord>;
  // wasActive is read under the membership's row lock, before the change.
  applyChange(change: TOrgMemberChange): Promise<{ wasActive: boolean; membership: TMembershipRecord }>;
};

export const orgScopeOf = (actor: TActorContext) => ({ scope: AccessScope.Organization as const, orgId: actor.org.id });

// Only custom roles depend on the plan, so skip the read otherwise.
export const orgPlanFlags = async (
  licenseService: TLicenseService,
  orgId: string,
  roles: TRoleInput[]
): Promise<TMembershipPlanFlags> => {
  if (roles.every((role) => OrgRoles.isBuiltInRole(role.role))) {
    return { customRoles: false, temporaryAccess: true };
  }
  const plan = await licenseService.getPlan(orgId);
  return { customRoles: plan.has(PlanFeature.Rbac), temporaryAccess: true };
};

export const orgMemberWrites = (memberships: TMembershipsTransaction): TOrgMemberWrites => ({
  addMember: async ({ orgId, actor, roles, customRoleIds, status, inviteEmail }) => {
    const {
      added: [membership]
    } = await memberships.addMembers({
      scope: { scope: AccessScope.Organization, orgId },
      actors: [actor],
      roles,
      customRoleIds,
      status,
      inviteEmails: inviteEmail ? new Map([[actor.id, inviteEmail]]) : undefined,
      ifAlreadyMember: "refuse"
    });
    return membership.toJSON();
  },
  applyChange: async ({ orgId, membershipId, actor, roles, isActive, attributes, mustRetainAdmin }) => {
    const { wasActive, membership } = await memberships.changeMembership({
      membershipId,
      roles,
      isActive,
      mustRetainRole: mustRetainAdmin ? OrgRoles.retainAdminIn(orgId) : undefined
    });
    if (attributes && actor.isPrincipalActor()) await memberships.replaceAttributes({ orgId, actor, attributes });
    return { wasActive, membership: membership.toJSON() };
  }
});
