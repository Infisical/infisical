import { AccessScope } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { OrgMemberRules } from "@app/domains/platform/organizations/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { BadRequestError } from "@app/lib/errors";
import { auditRevokedProjectAccess } from "@app/services/org/org-access-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { OrgAccessRemovalCause } from "@app/services/org/org-membership-events";
import { TUserAliasDALFactory } from "@app/services/user-alias/user-alias-dal";

import { TProjectAccessRevokeServiceFactory, TRevokedProjectAccess } from "../membership/project-access-revoke-service";

type TDeleteOrgMemberships = {
  orgMembershipIds: string[];
  orgId: string;
  orgDAL: Pick<TOrgDALFactory, "transaction" | "find">;
  membershipService: Pick<TMembershipService, "within">;
  userAliasDAL: Pick<TUserAliasDALFactory, "delete">;
  usageMeteringService: TUsageMeteringService;
  userId?: string;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

// Removes the users from the org and its sub-orgs outright, org rows, groups and project access included.
// Access Control's removal emits the event so the reconcile consumer can confirm nothing's left; the sub-org rows
// emit nothing of their own, since the consumer expands an org's event to its sub-orgs. The project access entry is
// written here since the consumer only audits rows it deleted itself.
export const deleteOrgMembershipsFn = async ({
  orgMembershipIds,
  orgId,
  orgDAL,
  membershipService,
  userAliasDAL,
  usageMeteringService,
  userId,
  projectAccessRevokeService,
  auditLogService
}: TDeleteOrgMemberships) => {
  let sendPamCancellations = () => {};
  let revoked: TRevokedProjectAccess[] = [];

  const deletedMemberships = await orgDAL.transaction(async (tx) => {
    const memberships = membershipService.within(sealKnexTransaction(tx));
    const { removed } = await memberships.removeMembers({
      scope: { scope: AccessScope.Organization, orgId },
      membershipIds: orgMembershipIds,
      mustRetainRole: OrgMemberRules.retainAdminIn(orgId)
    });
    const orgMemberships = removed.map((membership) => membership.toJSON());

    const membershipUserIds = orgMemberships
      .filter((member) => Boolean(member.actorUserId))
      .map((member) => member.actorUserId) as string[];

    if (userId && membershipUserIds.includes(userId)) {
      throw new BadRequestError({ message: "You cannot remove yourself from an organization" });
    }

    if (!membershipUserIds.length) {
      return orgMemberships;
    }

    await userAliasDAL.delete(
      {
        $in: {
          userId: membershipUserIds
        },
        orgId
      },
      tx
    );

    const childOrgIds = (await orgDAL.find({ rootOrgId: orgId }, { tx })).map((org) => org.id);
    const orgIds = [orgId, ...childOrgIds];

    for await (const childOrgId of childOrgIds) {
      await memberships.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: childOrgId },
        actors: membershipUserIds.map((id) => ActorRef.user(id)),
        emitRemovalEvent: false
      });
    }

    // Only groups these orgs own: a root group linked into a sub-org belongs to the root org, so
    // removal from the sub-org must not take the user out of it.
    await memberships.removeFromOrgOwnedGroups({ orgIds, userIds: membershipUserIds, identityIds: [] });

    ({ revoked, sendPamCancellations } = await projectAccessRevokeService.revokeActorsInOrgs(
      { orgIds, userIds: membershipUserIds },
      tx
    ));

    return orgMemberships;
  });

  // After the commit: seat sync calls the License Server.
  await usageMeteringService.syncSeats(orgId);
  sendPamCancellations();
  await auditRevokedProjectAccess({ auditLogService, revoked, reason: OrgAccessRemovalCause.RemovedFromOrg });

  return deletedMemberships;
};
