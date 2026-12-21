import { AccessScope } from "@app/db/schemas";
import { TAlertRecipientService } from "@app/domains/platform/alerting/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import type { TAccountDeletionService } from "@app/domains/platform/user-accounts/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { TMembershipUserDALFactory } from "@app/services/membership-user/membership-user-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";
import { deleteUsersInTransaction, emitUserDeletionMeters } from "@app/services/user/user-deletion-fns";

type TInstanceUserServiceFactoryDep = {
  accountDeletionService: Pick<TAccountDeletionService, "authorizeAdminDeletion" | "within">;
  userDAL: Pick<TUserDALFactory, "transaction">;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "find">;
  alertRecipientService: Pick<TAlertRecipientService, "within">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
  usageMeteringService: TUsageMeteringService;
};

export type TInstanceUserServiceFactory = ReturnType<typeof instanceUserServiceFactory>;

// Deleting users from the admin console. User Accounts decides whether the delete may happen; the transaction stays
// here because it also ends the users' PAM sessions and drops their alert recipients, which legacy code still owns.
export const instanceUserServiceFactory = ({
  accountDeletionService,
  userDAL,
  membershipUserDAL,
  alertRecipientService,
  pamSessionDAL,
  gatewayConnectionService,
  eventBusService,
  usageMeteringService
}: TInstanceUserServiceFactoryDep) => {
  // One user or several: User Accounts words its refusal differently for each.
  const deleteUsers = async (target: { userId: string } | { userIds: string[] }) => {
    await accountDeletionService.authorizeAdminDeletion(target);
    const userIds = "userId" in target ? [target.userId] : target.userIds;

    // Read before the delete wipes them: these are the orgs whose seat counts change.
    const orgMemberships = await membershipUserDAL.find({
      scope: AccessScope.Organization,
      $in: { actorUserId: userIds }
    });

    let sendPamCancellations = () => {};
    const users = await userDAL.transaction(async (tx) => {
      const deletion = await deleteUsersInTransaction(
        { accountDeletionService, alertRecipientService, pamSessionDAL, gatewayConnectionService, eventBusService },
        { userIds, orgIds: orgMemberships.map((membership) => membership.scopeOrgId), tx }
      );
      sendPamCancellations = deletion.sendPamCancellations;
      return deletion.deletedUsers.map((deletedUser) => deletedUser.toJSON());
    });
    sendPamCancellations();

    emitUserDeletionMeters(usageMeteringService, [
      ...new Set(orgMemberships.map((membership) => membership.scopeOrgId).filter((id): id is string => Boolean(id)))
    ]);
    return users;
  };

  return { deleteUsers };
};
