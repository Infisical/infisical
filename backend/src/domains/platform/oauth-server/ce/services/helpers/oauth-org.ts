import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TOrganizationSettings, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

// Clients only ever live on a root org, and so do the things the grants read: MFA enforcement, the OIDC SSO config,
// OIDC user aliases. Asserted rather than assumed, because if sub-orgs are ever allowed to own clients, an exchange would
// verify subject tokens against the sub-org's own OIDC config and look up aliases in the wrong org.
export const assertOauthOrg = async (
  organizationsService: Pick<TOrganizationsService, "findOrganizationSettings">,
  orgId: string
): Promise<TOrganizationSettings> => {
  const org = await organizationsService.findOrganizationSettings(orgId);
  if (!org) throw new EntityNotFoundError({ message: "OAuth client organization not found" });

  if (org.rootOrgId && org.rootOrgId !== org.id) {
    throw new RuleViolationError({
      message:
        "OAuth applications are managed and authorized on the parent organization, not on a sub-organization. Switch to the parent organization and try again."
    });
  }

  return org;
};
