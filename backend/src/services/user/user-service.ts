import { AccessScope, OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { TOneTimeTokenService, TokenType } from "@app/domains/platform/user-accounts/ce/module";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { terminatePamSessionsForUsers } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { PgSqlLock } from "@app/keystore/keystore";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { AlertPrincipalType } from "@app/services/alert/alert-types";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TOrgDeletionServiceFactory } from "@app/services/org/org-deletion-service";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";

import { AuthModeSignUpTokenPayload } from "../auth/auth-type";
import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { TUserDALFactory } from "./user-dal";

type TUserServiceFactoryDep = {
  userDAL: Pick<
    TUserDALFactory,
    "find" | "findOne" | "findById" | "transaction" | "updateById" | "update" | "deleteById" | "delete"
  >;
  orgDAL: Pick<
    TOrgDALFactory,
    | "findById"
    | "find"
    | "findActiveEffectiveOrgMembershipsByUserId"
    | "findOrgsWhereUserIsLastMember"
    | "lockOrgTreeAccessForDeletion"
  >;
  orgDeletionService: Pick<TOrgDeletionServiceFactory, "deleteOrganization">;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "find" | "findOrgsWhereUserIsLastAdmin">;
  oneTimeTokenService: Pick<TOneTimeTokenService, "issue" | "consume">;
  smtpService: Pick<TSmtpService, "sendMail">;
  orgPermissionService: TOrgPermissionService;
  actorContextService: TActorContextService;
  ssoSessionService: TSsoSessionService;
  userAliasDAL: Pick<TUserAliasDALFactory, "findOne">;
  usageMeteringService: TUsageMeteringService;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "deleteByPrincipals">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
};

export type TUserServiceFactory = ReturnType<typeof userServiceFactory>;

export const userServiceFactory = ({
  userDAL,
  orgDAL,
  orgDeletionService,
  membershipUserDAL,
  oneTimeTokenService,
  smtpService,
  orgPermissionService,
  actorContextService,
  ssoSessionService,
  userAliasDAL,
  usageMeteringService,
  alertChannelRecipientDAL,
  pamSessionDAL,
  gatewayV2Service
}: TUserServiceFactoryDep) => {
  const sendEmailVerificationCode = async (token: string) => {
    const config = getConfig();

    const { aliasId, userId, authTokenType } = crypto
      .jwt()
      .verify(token, config.AUTH_SECRET) as AuthModeSignUpTokenPayload;
    if (authTokenType !== AuthTokenType.SIGNUP_TOKEN) throw new BadRequestError({ name: "Invalid auth token type" });

    const user = await userDAL.findById(userId);
    if (!user) throw new BadRequestError({ message: "Invalid token" });

    let { isEmailVerified } = user;
    if (aliasId) {
      const userAlias = await userAliasDAL.findOne({ userId: user.id, id: aliasId });
      if (!userAlias) throw new NotFoundError({ name: `User alias with ID '${aliasId}' not found` });
      isEmailVerified = userAlias.isEmailVerified;
    }

    if (!user.email) throw new BadRequestError({ message: "Invalid token" });
    if (isEmailVerified) throw new BadRequestError({ name: "Invalid token" });

    const userToken = await oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_VERIFICATION,
      userId: user.id,
      aliasId
    });

    await smtpService.sendMail({
      template: SmtpTemplates.EmailVerification,
      subjectLine: `Infisical confirmation code: ${userToken}`,
      recipients: [user.email],
      substitutions: {
        code: userToken
      }
    });
  };

  const removeMyDuplicateAccounts = async (email: string, userId: string) => {
    const users = await userDAL.find({ email });
    const duplicatedAccounts = users?.filter((el) => el.id !== userId);
    const myAccount = users?.find((el) => el.id === userId);
    if (duplicatedAccounts.length && myAccount) {
      await userDAL.transaction(async (tx) => {
        const duplicatedAccountIds = duplicatedAccounts.map((el) => el.id);
        await userDAL.delete({ $in: { id: duplicatedAccountIds } }, tx);
        await alertChannelRecipientDAL.deleteByPrincipals(
          {
            principalType: AlertPrincipalType.USER,
            principalIds: duplicatedAccountIds
          },
          tx
        );
        await userDAL.updateById(userId, { username: (myAccount.email || myAccount.username).toLowerCase() }, tx);
      });
    }
  };

  const $formatOrgNames = (orgs: { name: string }[]) => {
    const isSingleOrg = orgs.length === 1;
    return {
      isSingleOrg,
      orgNoun: isSingleOrg ? "the organization" : "the organizations",
      orgNames: orgs.map((org) => `'${org.name}'`).join(", ")
    };
  };

  const getMyDeletionEligibility = async (userId: string) => {
    // If the deleting user is the only remaining server admin, block self-deletion.
    // The super_admin table's `initialized` flag is not reset on user delete, so
    // letting the last super admin self-delete leaves /admin/signup permanently
    // redirecting to /login — the instance becomes unrecoverable without direct
    // DB intervention (#6091). The super-admin-service.deleteUser path enforces
    // the same guard for admin-initiated deletes; this mirrors it for self-delete.
    const userToDelete = await userDAL.findById(userId);
    let isOnlyServerAdmin = false;
    if (userToDelete?.superAdmin) {
      const superAdmins = await userDAL.find({ superAdmin: true });
      isOnlyServerAdmin = superAdmins.length === 1 && superAdmins[0].id === userId;
    }

    // If nobody's left to sign in, nobody can cancel billing, so these orgs go with the account.
    const lastMemberOrgs = await orgDAL.findOrgsWhereUserIsLastMember(userId);

    // Skip orgs that get deleted with the account, plus their sub-orgs since those cascade.
    const deletedOrgIds = new Set(lastMemberOrgs.map((org) => org.id));
    const lastAdminOrgs = (await membershipUserDAL.findOrgsWhereUserIsLastAdmin(userId)).filter(
      (org) => !deletedOrgIds.has(org.id) && !(org.rootOrgId && deletedOrgIds.has(org.rootOrgId))
    );

    return {
      canDelete: !isOnlyServerAdmin && !lastAdminOrgs.length,
      isOnlyServerAdmin,
      lastMemberOrganizations: lastMemberOrgs,
      lastAdminOrganizations: lastAdminOrgs.map(({ id, name }) => ({ id, name }))
    };
  };

  const deleteUser = async (
    userId: string,
    { actor, lastMemberOrganizationIds }: { actor: TActorContext; lastMemberOrganizationIds?: string[] }
  ) => {
    const {
      isOnlyServerAdmin,
      lastMemberOrganizations: lastMemberOrgs,
      lastAdminOrganizations
    } = await getMyDeletionEligibility(userId);

    if (isOnlyServerAdmin) {
      throw new BadRequestError({
        message:
          "Cannot delete the only server admin on this instance. Promote another user to server admin before deleting this account."
      });
    }

    if (lastAdminOrganizations.length) {
      const { orgNoun, orgNames } = $formatOrgNames(lastAdminOrganizations);
      throw new BadRequestError({
        message: `You are the only admin of ${orgNoun} ${orgNames}. Promote another member to admin before deleting your account.`
      });
    }

    // Only delete what the user actually saw. If the list changed, make them look again.
    const confirmedOrgIds = new Set(lastMemberOrganizationIds ?? []);
    const matchesConfirmed =
      lastMemberOrgs.length === confirmedOrgIds.size && lastMemberOrgs.every((org) => confirmedOrgIds.has(org.id));
    if (!matchesConfirmed) {
      const { isSingleOrg, orgNoun, orgNames } = $formatOrgNames(lastMemberOrgs);
      if (!lastMemberOrganizationIds) {
        throw new BadRequestError({
          message: `You are the last member of ${orgNoun} ${orgNames}. Invite another member, or delete ${isSingleOrg ? "it" : "them"} along with your account.`
        });
      }
      if (!lastMemberOrgs.length) {
        throw new BadRequestError({
          message:
            "You are no longer the last member of any organization. Review your account deletion and try again; nothing was deleted."
        });
      }
      throw new BadRequestError({
        message: `The organizations you are the last member of have changed. You are now the last member of ${orgNoun} ${orgNames}. Review them and try again; nothing was deleted.`
      });
    }

    for await (const org of lastMemberOrgs) {
      try {
        const orgActor = await actorContextService.forPrincipal({ principal: actor.principal, orgId: org.id });
        await orgPermissionService.getOrgPermission({ actor: orgActor, scope: OrganizationActionScope.Any });
        const ssoRefusal = await ssoSessionService.findSsoSessionRefusal(orgActor);
        if (ssoRefusal) throw new ForbiddenRequestError({ message: ssoRefusal.message });
      } catch (error) {
        if (!(error instanceof ForbiddenRequestError) && !(error instanceof PermissionDeniedError)) throw error;
        throw new ForbiddenRequestError({
          message: `Your current login cannot delete the organization '${org.name}': ${error.message} Log in to that organization and delete it, or delete your account from there; nothing was deleted.`
        });
      }
    }

    // Orgs first, one tx each. If one fails the account sticks around so a retry can finish the job.
    for await (const org of lastMemberOrgs) {
      await orgDeletionService.deleteOrganization(org.id, async (tx) => {
        if (tx) await orgDAL.lockOrgTreeAccessForDeletion(org.id, tx);
        const lastMemberOrgsNow = await orgDAL.findOrgsWhereUserIsLastMember(userId, tx);
        if (!lastMemberOrgsNow.some((orgNow) => orgNow.id === org.id)) {
          throw new BadRequestError({
            message: `Another member joined the organization '${org.name}' while your account was being deleted, so the organization and your account were kept. Review your account deletion and try again.`
          });
        }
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
      if (lastAdminOrgsNow.length) {
        const { orgNoun, orgNames } = $formatOrgNames(lastAdminOrgsNow);
        throw new BadRequestError({
          message: `You are now the only admin of ${orgNoun} ${orgNames}. Promote another member to admin before deleting your account.`
        });
      }

      sendPamCancellations = await terminatePamSessionsForUsers({
        orgIds: memberOrgIds,
        userIds: [userId],
        pamSessionDAL,
        gatewayV2Service,
        tx
      });

      const deletedUser = await userDAL.deleteById(userId, tx);

      await alertChannelRecipientDAL.deleteByPrincipals(
        {
          principalType: AlertPrincipalType.USER,
          principalIds: [userId]
        },
        tx
      );

      return deletedUser;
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
        // Send email to user to confirm account deletion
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
      logger.error(error, `Failed to send account deletion confirmation email to ${user.email}`);
    }

    return user;
  };

  return {
    sendEmailVerificationCode,
    deleteUser,
    getMyDeletionEligibility,
    removeMyDuplicateAccounts
  };
};
