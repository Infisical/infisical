import { AccessScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { AccountDeletion, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { terminatePamSessionsForUsers } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { PgSqlLock } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { AlertPrincipalType } from "@app/services/alert/alert-types";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TOrgDeletionServiceFactory } from "@app/services/org/org-deletion-service";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";

import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TUserDALFactory } from "./user-dal";

type TUserDeletionServiceFactoryDep = {
  userService: Pick<TUserService, "authorizeSelfDeletion" | "within">;
  userDAL: Pick<TUserDALFactory, "transaction">;
  orgDAL: Pick<TOrgDALFactory, "findOrgsWhereUserIsLastMember" | "lockOrgTreeAccessForDeletion">;
  orgDeletionService: Pick<TOrgDeletionServiceFactory, "deleteOrganization">;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "find" | "findOrgsWhereUserIsLastAdmin">;
  smtpService: Pick<TSmtpService, "sendMail">;
  usageMeteringService: TUsageMeteringService;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "deleteByPrincipals">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
};

export type TUserDeletionServiceFactory = ReturnType<typeof userDeletionServiceFactory>;

export const userDeletionServiceFactory = ({
  userService,
  userDAL,
  orgDAL,
  orgDeletionService,
  membershipUserDAL,
  smtpService,
  usageMeteringService,
  alertChannelRecipientDAL,
  pamSessionDAL,
  gatewayConnectionService,
  eventBusService
}: TUserDeletionServiceFactoryDep) => {
  const removeMyDuplicateAccounts = async (email: string, userId: string) => {
    await userDAL.transaction(async (tx) => {
      const duplicatedAccountIds = await userService
        .within(sealKnexTransaction(tx))
        .removeDuplicateAccounts({ userId, email });
      if (!duplicatedAccountIds.length) return;
      // principalId carries no FK, so the user rows going away leave recipient rows behind.
      await alertChannelRecipientDAL.deleteByPrincipals(
        { principalType: AlertPrincipalType.USER, principalIds: duplicatedAccountIds },
        tx
      );
    });
  };

  // The account is always the actor's own: the authorization below is evaluated for the actor's login.
  const deleteUser = async ({
    actor,
    lastMemberOrganizationIds
  }: {
    actor: TActorContext;
    lastMemberOrganizationIds?: string[];
  }) => {
    const userId = actor.principal.id;
    const lastMemberOrgs = await userService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds });

    // Orgs first, one tx each. If one fails the account sticks around so a retry can finish the job.
    for await (const org of lastMemberOrgs) {
      await orgDeletionService.deleteOrganization(org.id, async (tx) => {
        if (tx) await orgDAL.lockOrgTreeAccessForDeletion(org.id, tx);
        const lastMemberOrgsNow = await orgDAL.findOrgsWhereUserIsLastMember(userId, tx);
        if (!lastMemberOrgsNow.some((orgNow) => orgNow.id === org.id)) throw AccountDeletion.memberJoined(org);
      });
    }

    let memberOrgIds: string[] = [];
    let sendPamCancellations = () => {};

    const user = await userDAL.transaction(async (tx) => {
      const orgMemberships = await membershipUserDAL.find(
        { scope: AccessScope.Organization, actorUserId: userId },
        { tx }
      );
      // Can't hold locks across the org deletes, so redo the check under the per-org lock admin demotions and
      // removals take too. Sorted so overlapping txs can't deadlock.
      memberOrgIds = [...new Set(orgMemberships.map((m) => m.scopeOrgId))].sort();
      for await (const orgId of memberOrgIds) {
        await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.LastAdminGuard("org", orgId)]);
      }
      const lastAdminOrgsNow = await membershipUserDAL.findOrgsWhereUserIsLastAdmin(userId, tx);
      if (lastAdminOrgsNow.length) throw AccountDeletion.becameLastAdmin(lastAdminOrgsNow);

      sendPamCancellations = await terminatePamSessionsForUsers({
        orgIds: memberOrgIds,
        userIds: [userId],
        pamSessionDAL,
        gatewayConnectionService,
        eventBusService,
        tx
      });

      const [deletedUser] = await userService.within(sealKnexTransaction(tx)).deleteUsers([userId]);

      await alertChannelRecipientDAL.deleteByPrincipals(
        {
          principalType: AlertPrincipalType.USER,
          principalIds: [userId]
        },
        tx
      );

      return deletedUser?.toJSON();
    });

    sendPamCancellations();

    // Deleting the user cascades its org, project, and group memberships, so every identity meter changes.
    memberOrgIds.forEach((orgId) => {
      usageMeteringService.emit(orgId, Meter.Identities);
      usageMeteringService.emit(orgId, Meter.UserIdentities);
      usageMeteringService.emit(orgId, Meter.SecretIdentities);
      usageMeteringService.emit(orgId, Meter.PamIdentities);
    });

    try {
      if (user?.email) {
        await smtpService.sendMail({
          template: SmtpTemplates.AccountDeletionConfirmation,
          subjectLine: "Your Infisical account has been deleted",
          recipients: [user.email],
          substitutions: {
            email: user.email
          }
        });
      }
    } catch (error) {
      logger.error(error, `Failed to send account deletion confirmation email to ${user?.email}`);
    }

    return user;
  };

  return {
    deleteUser,
    removeMyDuplicateAccounts
  };
};
