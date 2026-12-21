import { AccessScope } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type { TInstanceOrganizationService } from "@app/domains/platform/instance-management/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TMembershipUserDALFactory } from "@app/services/membership-user/membership-user-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TProjectAccessRevokeServiceFactory } from "@app/services/membership/project-access-revoke-service";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { deleteOrgMembershipsFn } from "@app/services/org/org-fns";
import { TOrgServiceFactory } from "@app/services/org/org-service";
import { TUserAliasDALFactory } from "@app/services/user-alias/user-alias-dal";

type TInstanceOrganizationServiceFactoryDep = {
  instanceOrganizationService: TInstanceOrganizationService;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  orgDAL: TOrgDALFactory;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "findOne">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "findOne">;
  userAliasDAL: Pick<TUserAliasDALFactory, "delete">;
  orgUserMembershipService: Pick<TOrgUserMembershipService, "within">;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  usageMeteringService: TUsageMeteringService;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export type TInstanceOrganizationServiceFactory = ReturnType<typeof instanceOrganizationServiceFactory>;

// The admin console's organization flows that still run on legacy code: the list is one query across tables several
// domains own, creating an organization bootstraps its products, and removing a member revokes project access.
// Instance Management owns the rules of the create; the rest moves there as those owners migrate.
export const instanceOrganizationServiceFactory = ({
  instanceOrganizationService,
  orgService,
  orgDAL,
  membershipUserDAL,
  membershipRoleDAL,
  userAliasDAL,
  orgUserMembershipService,
  projectAccessRevokeService,
  usageMeteringService,
  auditLogService
}: TInstanceOrganizationServiceFactoryDep) => {
  const listOrganizations = ({ offset, limit, searchTerm }: { offset: number; limit: number; searchTerm: string }) =>
    orgDAL.findOrganizationsByFilter({ offset, searchTerm, sortBy: "name", limit });

  const createOrganization = async ({
    name,
    inviteAdminEmails,
    inviterUserId
  }: {
    name: string;
    inviteAdminEmails: string[];
    inviterUserId: string;
  }) => {
    const invite = await instanceOrganizationService.authorizeCreate({ inviteAdminEmails });

    const { organization, admins } = await orgDAL.transaction(async (tx) => {
      const org = await orgService.createOrganization({ orgName: name }, tx);
      return {
        organization: org,
        admins: await instanceOrganizationService
          .within(sealKnexTransaction(tx))
          .inviteAdmins({ organizationId: org.id, invite })
      };
    });

    await instanceOrganizationService.finishCreate({ organization, admins, inviterUserId });
    return organization;
  };

  const removeMember = async ({
    organizationId,
    membershipId,
    actor
  }: {
    organizationId: string;
    membershipId: string;
    actor: TPrincipal;
  }) => {
    const removedByUserId = actor.type === ActorType.USER ? actor.id : undefined;
    if (removedByUserId) {
      const orgMembership = await membershipUserDAL.findOne({
        scope: AccessScope.Organization,
        id: membershipId,
        scopeOrgId: organizationId
      });
      if (!orgMembership) {
        throw new NotFoundError({ name: "Organization Membership", message: "Organization membership not found" });
      }
      if (orgMembership.actorUserId === removedByUserId) {
        throw new BadRequestError({
          message: "You cannot remove yourself from the organization from the instance management panel."
        });
      }
    }

    const membershipRole = await membershipRoleDAL.findOne({ membershipId });
    if (!membershipRole) {
      throw new NotFoundError({ name: "Membership Role", message: "Membership role not found" });
    }
    const [organizationMembership] = await deleteOrgMembershipsFn({
      orgMembershipIds: [membershipId],
      orgId: organizationId,
      orgDAL,
      orgUserMembershipService,
      userAliasDAL,
      usageMeteringService,
      userId: removedByUserId,
      projectAccessRevokeService,
      auditLogService
    });

    usageMeteringService.emit(organizationId, Meter.SecretIdentities);
    usageMeteringService.emit(organizationId, Meter.PamIdentities);
    return { ...organizationMembership, role: membershipRole.role, orgId: organizationId };
  };

  return { listOrganizations, createOrganization, removeMember };
};
