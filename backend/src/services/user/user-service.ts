import { Knex } from "knex";

import { AccessScope, OrganizationActionScope, TUsers } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { TOneTimeTokenService, TSessionService, TokenType } from "@app/domains/platform/user-accounts/ce/module";
import { TEmailDomainDALFactory } from "@app/ee/services/email-domain/email-domain-dal";
import { EmailDomainStatus } from "@app/ee/services/email-domain/email-domain-types";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { terminatePamSessionsForUsers } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { PgSqlLock } from "@app/keystore/keystore";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { AlertPrincipalType } from "@app/services/alert/alert-types";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TOrgDeletionServiceFactory } from "@app/services/org/org-deletion-service";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";

import { AuthModeSignUpTokenPayload } from "../auth/auth-type";
import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { TUserDALFactory } from "./user-dal";
import { TUpdateUserEmailDTO, TVerifyCurrentEmailOTPDTO } from "./user-types";

// Enforce a minimum execution time so response timing cannot disclose whether an email
// address already has an account.
const enforceMinimumExecutionTime = async (startTime: Date, minimumMs = 2000) => {
  const elapsedMs = new Date().getTime() - startTime.getTime();
  if (elapsedMs < minimumMs) {
    await new Promise((resolve) => {
      setTimeout(resolve, minimumMs - elapsedMs);
    });
  }
};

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
  sessionService: Pick<TSessionService, "revokeAllSessions">;
  smtpService: Pick<TSmtpService, "sendMail">;
  orgPermissionService: TOrgPermissionService;
  actorContextService: TActorContextService;
  ssoSessionService: TSsoSessionService;
  userAliasDAL: Pick<TUserAliasDALFactory, "findOne" | "find" | "updateById" | "delete">;
  usageMeteringService: TUsageMeteringService;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "deleteByPrincipals">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "find">;
};

export type TUserServiceFactory = ReturnType<typeof userServiceFactory>;

export const userServiceFactory = ({
  userDAL,
  orgDAL,
  orgDeletionService,
  membershipUserDAL,
  oneTimeTokenService,
  sessionService,
  smtpService,
  orgPermissionService,
  actorContextService,
  ssoSessionService,
  userAliasDAL,
  usageMeteringService,
  alertChannelRecipientDAL,
  emailDomainDAL,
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

  /**
   * Returns why this account's email is managed elsewhere, or null when the user owns it. SCIM
   * provisions the address from the directory; SSO enforcement makes the IdP authoritative for it
   * and overwrites whatever is set here on the next login, so offering the change would be a lie.
   *
   * Enforcement only reaches an address on a domain the enforcing org has verified, since
   * syncSsoUserProfile refuses to rename anything else. The user row is global, so membership in an
   * enforced org is not on its own a claim over the address: someone whose mailbox sits outside that
   * org's domains still owns it and keeps the change.
   */
  const $getManagedEmailReason = async (user: Pick<TUsers, "id" | "username">, tx?: Knex) => {
    const userOrgs = await membershipUserDAL.find(
      {
        actorUserId: user.id,
        scope: AccessScope.Organization
      },
      { tx }
    );

    if (userOrgs.length === 0) {
      return null;
    }

    const orgIds = userOrgs.map((membership) => membership.scopeOrgId);
    const organizations = await orgDAL.find({ $in: { id: orgIds } }, { tx });

    if (organizations.some((org) => org.scimEnabled)) {
      return "Email changes are disabled because SCIM is enabled for one or more of your organizations";
    }

    const authEnforcedOrgIds = organizations.filter((org) => org.authEnforced).map((org) => org.id);
    if (!authEnforcedOrgIds.length) {
      return null;
    }

    const emailDomain = user.username.split("@")[1]?.toLowerCase().trim();
    if (!emailDomain) {
      return null;
    }

    const [managedDomain] = await emailDomainDAL.find(
      {
        domain: emailDomain,
        status: EmailDomainStatus.Verified,
        $in: { orgId: authEnforcedOrgIds }
      },
      { tx, limit: 1 }
    );

    if (managedDomain) {
      return "Email changes are disabled because your address is on a domain belonging to an organization that enforces SSO. Your email address is managed by your identity provider.";
    }

    return null;
  };

  const requestEmailChangeOTP = async ({ userId, newEmail }: TUpdateUserEmailDTO) => {
    const startTime = new Date();
    const normalizedNewEmail = sanitizeEmail(newEmail);
    validateEmail(normalizedNewEmail);
    if (isDisposableEmail(normalizedNewEmail)) {
      throw new BadRequestError({
        message: `Email address '${normalizedNewEmail}' is from a disposable email provider. Use a different email address.`,
        name: "RequestEmailChangeOTP"
      });
    }
    const changeEmailOTP = await userDAL.transaction(async (tx) => {
      const user = await userDAL.findById(userId, tx);
      if (!user)
        throw new NotFoundError({ message: `User with ID '${userId}' not found`, name: "RequestEmailChangeOTP" });

      if (user.authMethods?.includes(AuthMethod.LDAP)) {
        throw new BadRequestError({ message: "Cannot update email for LDAP users", name: "RequestEmailChangeOTP" });
      }

      if (!user.email) {
        throw new BadRequestError({
          message: "Cannot change email: no current email address is set on this account.",
          name: "RequestEmailChangeOTP"
        });
      }

      if (normalizedNewEmail === user.email.toLowerCase() || normalizedNewEmail === user.username.toLowerCase()) {
        throw new BadRequestError({
          message: "The new email address must be different from your current email address.",
          name: "RequestEmailChangeOTP"
        });
      }

      const managedEmailReason = await $getManagedEmailReason(user, tx);
      if (managedEmailReason) {
        throw new BadRequestError({ message: managedEmailReason, name: "RequestEmailChangeOTP" });
      }

      // Availability of the requested address is deliberately NOT checked here: step 1
      // behaves identically whether or not the address is taken (anti-enumeration). The
      // outcome is only ever disclosed to the requested address itself, in step 2.

      // Step 1 of 2: send OTP to the CURRENT email so the legitimate owner must approve
      // the change before anything is sent to the new address.
      const otpCode = await oneTimeTokenService.issue({
        type: TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP,
        userId,
        payload: newEmail.toLowerCase()
      });

      await smtpService.sendMail({
        template: SmtpTemplates.EmailChangeRequestNotification,
        subjectLine: "Confirm your Infisical email change",
        recipients: [user.email],
        substitutions: {
          currentEmail: user.email,
          requestedEmail: newEmail.toLowerCase(),
          code: otpCode
        }
      });

      return { success: true, message: "Verification code sent to current email address" };
    });
    // Keep response timing uniform so it cannot disclose anything about existing users
    await enforceMinimumExecutionTime(startTime);
    return changeEmailOTP;
  };

  const verifyCurrentEmailOTP = async ({ userId, otpCode }: TVerifyCurrentEmailOTPDTO) => {
    const startTime = new Date();
    const result = await userDAL.transaction(async (tx) => {
      const user = await userDAL.findById(userId, tx);
      if (!user)
        throw new NotFoundError({ message: `User with ID '${userId}' not found`, name: "VerifyCurrentEmailOTP" });

      if (user.authMethods?.includes(AuthMethod.LDAP)) {
        throw new BadRequestError({ message: "Cannot update email for LDAP users", name: "VerifyCurrentEmailOTP" });
      }

      const managedEmailReason = await $getManagedEmailReason(user, tx);
      if (managedEmailReason) {
        throw new BadRequestError({ message: managedEmailReason, name: "VerifyCurrentEmailOTP" });
      }

      let tokenData;
      try {
        tokenData = await oneTimeTokenService.consume({
          type: TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP,
          userId,
          code: otpCode
        });
      } catch (error) {
        throw new BadRequestError({ message: "Invalid verification code", name: "VerifyCurrentEmailOTP" });
      }

      const newEmail = tokenData?.payload;
      if (!newEmail) {
        throw new BadRequestError({ message: "Invalid verification code", name: "VerifyCurrentEmailOTP" });
      }

      // Step 2 of 2: current-email control is proven, so only now is availability of the
      // requested address consulted. The API response stays identical whether the address
      // is taken or free (anti-enumeration); the outcome is disclosed only to the requested
      // address itself: a verification code if it is free, or an explanatory notice if it
      // already belongs to an account (its owner is the one party who already knows that
      // account exists).
      const existingUser = await userDAL.findOne({ username: newEmail }, tx);
      if (existingUser) {
        await smtpService.sendMail({
          template: SmtpTemplates.EmailChangeExistingAccount,
          subjectLine: "Email Change Request for Your Infisical Account",
          recipients: [newEmail],
          substitutions: {
            email: newEmail
          }
        });
      } else {
        const newEmailOtpCode = await oneTimeTokenService.issue({
          type: TokenType.TOKEN_EMAIL_CHANGE_OTP,
          userId,
          payload: newEmail
        });

        await smtpService.sendMail({
          template: SmtpTemplates.EmailVerification,
          subjectLine: "Infisical email change verification",
          recipients: [newEmail],
          substitutions: {
            code: newEmailOtpCode
          }
        });
      }

      return { success: true, newEmail };
    });
    // Keep response timing uniform between the taken/free branches (anti-enumeration)
    await enforceMinimumExecutionTime(startTime);
    return result;
  };

  const updateUserEmail = async ({
    userId,
    newEmail: unsanitizedEmail,
    otpCode
  }: TUpdateUserEmailDTO & { otpCode: string }) => {
    const newEmail = sanitizeEmail(unsanitizedEmail);
    validateEmail(newEmail);

    const changedUser = await userDAL.transaction(async (tx) => {
      const user = await userDAL.findById(userId, tx);
      if (!user) throw new NotFoundError({ message: `User with ID '${userId}' not found`, name: "UpdateUserEmail" });

      if (user.authMethods?.includes(AuthMethod.LDAP)) {
        throw new BadRequestError({ message: "Cannot update email for LDAP users", name: "UpdateUserEmail" });
      }

      const managedEmailReason = await $getManagedEmailReason(user, tx);
      if (managedEmailReason) {
        throw new BadRequestError({ message: managedEmailReason, name: "UpdateUserEmail" });
      }

      // Validate OTP and get the new email from token aliasId field
      let tokenData;
      try {
        tokenData = await oneTimeTokenService.consume({
          type: TokenType.TOKEN_EMAIL_CHANGE_OTP,
          userId,
          code: otpCode
        });
      } catch (error) {
        throw new BadRequestError({ message: "Invalid verification code", name: "UpdateUserEmail" });
      }

      // Verify the new email matches what was stored in payload
      const tokenNewEmail = tokenData?.payload;
      if (!tokenNewEmail || tokenNewEmail !== newEmail.toLowerCase()) {
        throw new BadRequestError({ message: "Invalid verification code", name: "UpdateUserEmail" });
      }

      // Final check if another user has this email
      const existingUser = await userDAL.findOne({ username: newEmail }, tx);
      if (existingUser) {
        throw new BadRequestError({ message: "Email is no longer available", name: "UpdateUserEmail" });
      }

      // Delete all user aliases since the email is changing
      await userAliasDAL.delete({ userId }, tx);

      // Ensure EMAIL auth method is included if not already present
      const currentAuthMethods = user.authMethods || [];
      const updatedAuthMethods = currentAuthMethods.includes(AuthMethod.EMAIL)
        ? currentAuthMethods
        : [...currentAuthMethods, AuthMethod.EMAIL];

      const updatedUser = await userDAL.updateById(
        userId,
        {
          email: newEmail.toLowerCase(),
          username: newEmail.toLowerCase(),
          authMethods: updatedAuthMethods
        },
        tx
      );

      // Revoke all sessions to force re-login
      await sessionService.revokeAllSessions(userId);

      return updatedUser;
    });
    return changedUser;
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
    requestEmailChangeOTP,
    verifyCurrentEmailOTP,
    updateUserEmail,
    deleteUser,
    getMyDeletionEligibility,
    removeMyDuplicateAccounts
  };
};
