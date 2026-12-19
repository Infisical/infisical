import { Actor } from "@app/domains/lib/actor-context";
import type { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

export type TActiveOrgMemberDeps = {
  membershipService: Pick<TMembershipService, "findEffectiveOrgMembership">;
  organizationsService: Pick<TOrganizationsService, "findRootOrgId">;
};

// The bar for acting as a user from outside their session: an accepted, active membership in the org, direct or
// through a group, the same as signing in.
export const isActiveOrgMember = async (
  { membershipService, organizationsService }: TActiveOrgMemberDeps,
  userId: string,
  orgId: string
): Promise<boolean> => {
  const membership = await membershipService.findEffectiveOrgMembership({ actor: Actor.user(userId), orgId });
  if (!membership?.isActive) return false;

  const rootOrgId = await organizationsService.findRootOrgId(orgId);
  if (!rootOrgId) return false;
  if (rootOrgId === orgId) return true;
  // Signing in to a sub-org also needs an active membership in its root org.
  const rootMembership = await membershipService.findEffectiveOrgMembership({
    actor: Actor.user(userId),
    orgId: rootOrgId,
    anyStatus: true
  });
  return Boolean(rootMembership?.isActive);
};
