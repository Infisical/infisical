import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { auditRevokedProjectAccess } from "@app/services/org/org-access-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { OrgAccessRemovalCause } from "@app/services/org/org-membership-events";

import { TProjectAccessRevokeServiceFactory, TRevokedProjectAccess } from "../membership/project-access-revoke-service";

type TDeleteOrgMemberships = {
  orgMembershipIds: string[];
  orgId: string;
  orgDAL: Pick<TOrgDALFactory, "transaction" | "find">;
  orgUserMembershipService: Pick<TOrgUserMembershipService, "within">;
  federatedAccountService: Pick<TFederatedAccountService, "within">;
  usageMeteringService: TUsageMeteringService;
  userId?: string;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

// Removes the users from the org and its sub-orgs outright, org rows, groups and project access included.
// Organizations decides and writes the membership side (orgUserMembershipService.within(tx).removeUsers); its removal
// emits the event so the reconcile consumer can confirm nothing's left. The project access entry is written here
// since the consumer only audits rows it deleted itself.
export const deleteOrgMembershipsFn = async ({
  orgMembershipIds,
  orgId,
  orgDAL,
  orgUserMembershipService,
  federatedAccountService,
  usageMeteringService,
  userId,
  projectAccessRevokeService,
  auditLogService
}: TDeleteOrgMemberships) => {
  let sendPamCancellations = () => {};
  let revoked: TRevokedProjectAccess[] = [];

  const deletedMemberships = await orgDAL.transaction(async (tx) => {
    const childOrgIds = (await orgDAL.find({ rootOrgId: orgId }, { tx })).map((org) => org.id);
    const { removed, userIds: membershipUserIds } = await orgUserMembershipService
      .within(sealKnexTransaction(tx))
      .removeUsers({ orgId, membershipIds: orgMembershipIds, subOrgIds: childOrgIds, removedByUserId: userId });

    if (!membershipUserIds.length) {
      return removed;
    }

    await federatedAccountService.within(sealKnexTransaction(tx)).unlinkFromOrg({ userIds: membershipUserIds, orgId });

    ({ revoked, sendPamCancellations } = await projectAccessRevokeService.revokeActorsInOrgs(
      { orgIds: [orgId, ...childOrgIds], userIds: membershipUserIds },
      tx
    ));

    return removed;
  });

  // After the commit: seat sync calls the License Server.
  await usageMeteringService.syncSeats(orgId);
  sendPamCancellations();
  await auditRevokedProjectAccess({ auditLogService, revoked, reason: OrgAccessRemovalCause.RemovedFromOrg });

  return deletedMemberships;
};
