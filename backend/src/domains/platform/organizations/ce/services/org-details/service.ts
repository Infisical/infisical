import { OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { isUserPrincipal } from "@app/lib/auth/principal";

import { TOrganizationRow, TOrganizationStore, TOrganizationWithSubOrgs, TUserOrganization } from "../dependencies";
import { TOrgPermissionService } from "../org-permission/service";

export type TOrganizationDetails = TOrganizationRow & { pamProjectId: string | null };

export type TOrgDetailsService = {
  // The request's org: the root org, or the sub-org when the actor is in one. orgId only picks the permission.
  getOrganization(input: { actor: TActorContext; orgId: string }): Promise<TOrganizationDetails>;
  // Root orgs the user has accepted a membership in.
  listUserOrganizations(userId: string): Promise<TUserOrganization[]>;
  listUserOrganizationsWithSubOrgs(userId: string): Promise<TOrganizationWithSubOrgs[]>;
  // One-way: denials are only recorded on the new privilege system.
  upgradePrivilegeSystem(input: { actor: TActorContext; orgId: string }): Promise<TOrganizationRow>;
};

export class OrgDetailsService implements TOrgDetailsService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationStore: TOrganizationStore,
    // The session lifetime an org without its own setting gets (JWT_REFRESH_LIFETIME).
    private readonly defaultUserTokenExpiration: string
  ) {}

  async getOrganization({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TOrganizationDetails> {
    await this.orgPermissionService.getOrgPermission({ actor, orgId });
    const { rootOrgId, id: actorOrgId } = actor.org;

    const rootOrg = await this.organizationStore.findRootWithAuthMethod(rootOrgId);
    if (!rootOrg) throw new EntityNotFoundError({ message: `Organization with ID '${rootOrgId}' not found` });

    let organization: TOrganizationRow = rootOrg;
    if (rootOrgId !== actorOrgId) {
      const subOrg = await this.organizationStore.findSubOrg(rootOrgId, actorOrgId);
      if (!subOrg) throw new EntityNotFoundError({ message: `Sub-organization with ID '${actorOrgId}' not found` });
      organization = subOrg;
    }

    return {
      ...organization,
      userTokenExpiration: organization.userTokenExpiration || this.defaultUserTokenExpiration,
      pamProjectId: await this.organizationStore.findLatestPamProjectId(organization.id)
    };
  }

  async listUserOrganizations(userId: string): Promise<TUserOrganization[]> {
    const organizations = await this.organizationStore.listUserOrganizations(userId);
    return organizations.filter((organization) => organization.userStatus !== OrgMembershipStatus.Invited);
  }

  listUserOrganizationsWithSubOrgs(userId: string): Promise<TOrganizationWithSubOrgs[]> {
    return this.organizationStore.listUserOrganizationsWithSubOrgs(userId);
  }

  async upgradePrivilegeSystem({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TOrganizationRow> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    if (!permission.hasRole({ slug: OrgMembershipRole.Admin })) {
      throw new PermissionDeniedError({
        message: "Insufficient privileges - only the organization admin can upgrade the privilege system."
      });
    }
    const { principal } = actor;
    if (!isUserPrincipal(principal)) {
      throw new EntityNotFoundError({ message: `User with ID '${principal.id}' not found` });
    }

    const upgraded = await this.organizationStore.markPrivilegeSystemUpgraded(actor.org.id, {
      initiatedByUsername: principal.username,
      at: new Date()
    });
    if (upgraded) return upgraded;
    if (await this.organizationStore.findById(actor.org.id)) {
      throw new RuleViolationError({ message: "Privilege system already upgraded" });
    }
    throw new EntityNotFoundError({ message: `Organization with ID '${actor.org.id}' not found` });
  }
}
