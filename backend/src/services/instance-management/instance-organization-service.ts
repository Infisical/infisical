import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type { TInstanceOrganizationService } from "@app/domains/platform/instance-management/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TProjectAccessRevokeServiceFactory } from "@app/services/membership/project-access-revoke-service";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { deleteOrgMembershipsFn } from "@app/services/org/org-fns";
import { TOrgServiceFactory } from "@app/services/org/org-service";

type TInstanceOrganizationServiceFactoryDep = {
  instanceOrganizationService: TInstanceOrganizationService;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  orgDAL: TOrgDALFactory;
  federatedAccountService: Pick<TFederatedAccountService, "within">;
  orgUserMembershipService: Pick<TOrgUserMembershipService, "within">;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  usageMeteringService: TUsageMeteringService;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export type TInstanceOrganizationServiceFactory = ReturnType<typeof instanceOrganizationServiceFactory>;

// Admin console org flows that still run on legacy code: org create bootstraps products, and member removal revokes
// project access. Instance Management owns the create's rules.
export const instanceOrganizationServiceFactory = ({
  instanceOrganizationService,
  orgService,
  orgDAL,
  federatedAccountService,
  orgUserMembershipService,
  projectAccessRevokeService,
  usageMeteringService,
  auditLogService
}: TInstanceOrganizationServiceFactoryDep) => {
  const createOrganization = async ({
    name,
    inviteAdminEmails,
    inviterUserId
  }: {
    name: string;
    inviteAdminEmails: string[];
    inviterUserId?: string;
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
    removedByUserId
  }: {
    organizationId: string;
    membershipId: string;
    removedByUserId?: string;
  }) => {
    const { role } = await instanceOrganizationService.authorizeMemberRemoval({
      organizationId,
      membershipId,
      removedByUserId
    });
    const [organizationMembership] = await deleteOrgMembershipsFn({
      orgMembershipIds: [membershipId],
      orgId: organizationId,
      orgDAL,
      orgUserMembershipService,
      federatedAccountService,
      usageMeteringService,
      userId: removedByUserId,
      projectAccessRevokeService,
      auditLogService
    });

    usageMeteringService.emit(organizationId, Meter.SecretIdentities);
    usageMeteringService.emit(organizationId, Meter.PamIdentities);
    return { ...organizationMembership, role, orgId: organizationId };
  };

  return { createOrganization, removeMember };
};
