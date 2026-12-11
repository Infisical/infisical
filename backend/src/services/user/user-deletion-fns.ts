import { Knex } from "knex";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TAccountDeletionService, User } from "@app/domains/platform/user-accounts/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { terminatePamSessionsForUsers } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { AlertPrincipalType } from "@app/services/alert/alert-types";

type TDeleteUsersInTransactionDep = {
  accountDeletionService: Pick<TAccountDeletionService, "within">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "deleteByPrincipals">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
  eventBusService: Pick<TEventBusService, "publish">;
};

// Terminates the users' live PAM sessions in `orgIds`, deletes the users and their alert recipient rows, all in the
// caller's transaction. The caller runs `sendPamCancellations` after its commit: the signals can't roll back.
export const deleteUsersInTransaction = async (
  {
    accountDeletionService,
    alertChannelRecipientDAL,
    pamSessionDAL,
    gatewayV2Service,
    eventBusService
  }: TDeleteUsersInTransactionDep,
  { userIds, orgIds, tx }: { userIds: string[]; orgIds: string[]; tx: Knex }
): Promise<{ deletedUsers: User[]; sendPamCancellations: () => void }> => {
  const sendPamCancellations = await terminatePamSessionsForUsers({
    orgIds,
    userIds,
    pamSessionDAL,
    gatewayV2Service,
    eventBusService,
    tx
  });

  const deletedUsers = await accountDeletionService.within(sealKnexTransaction(tx)).deleteUsers(userIds);
  // principalId carries no FK, so the user rows going away leave recipient rows behind.
  await alertChannelRecipientDAL.deleteByPrincipals(
    { principalType: AlertPrincipalType.USER, principalIds: userIds },
    tx
  );

  return { deletedUsers, sendPamCancellations };
};

// Deleting a user cascades its org, project and group memberships, so every identity meter changes in each org the
// user belonged to.
export const emitUserDeletionMeters = (usageMeteringService: TUsageMeteringService, orgIds: string[]) => {
  orgIds.forEach((orgId) => {
    usageMeteringService.emit(orgId, Meter.Identities);
    usageMeteringService.emit(orgId, Meter.UserIdentities);
    usageMeteringService.emit(orgId, Meter.SecretIdentities);
    usageMeteringService.emit(orgId, Meter.PamIdentities);
  });
};
