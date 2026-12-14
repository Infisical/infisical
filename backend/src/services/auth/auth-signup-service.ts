import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import type { TSessionIssuanceService, TSignupService } from "@app/domains/platform/user-accounts/ce/module";
import {
  TOneTimeTokenService,
  TokenType,
  AuthModeSignUpTokenPayload
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import { createBreachedPasswordError, isPasswordBreached } from "@app/lib/validator/breached-password";

import { TOrgDALFactory } from "../org/org-dal";
import { TOrgServiceFactory } from "../org/org-service";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { TUserDALFactory } from "../user/user-dal";
import { TAuthDALFactory } from "./auth-dal";
import { extractBearerToken, resolveInvitingOrgId } from "./auth-fns";
import { CompleteAccountType, TCompleteAccountDTO } from "./auth-signup-type";

// Completing an account stays here because creating the user's org and its product bootstraps share the transaction;
// the user and alias writes in it go through User Accounts' signupService.within. The steps before it live in User
// Accounts' signupService.
type TAuthSignupDep = {
  authDAL: Pick<TAuthDALFactory, "transaction">;
  userDAL: Pick<TUserDALFactory, "findById" | "transaction">;
  userAliasDAL: Pick<TUserAliasDALFactory, "findOne">;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  orgDAL: Pick<TOrgDALFactory, "findMembership" | "updateMembership">;
  oneTimeTokenService: Pick<TOneTimeTokenService, "consume">;
  sessionIssuanceService: Pick<TSessionIssuanceService, "issueUserTokens">;
  signupService: Pick<TSignupService, "within">;
  usageMeteringService: TUsageMeteringService;
};

const DUMMY_USER_ID = "00000000-0000-0000-0000-000000000000";

export type TAuthSignupFactory = ReturnType<typeof authSignupServiceFactory>;
export const authSignupServiceFactory = ({
  usageMeteringService,
  authDAL,
  userDAL,
  userAliasDAL,
  oneTimeTokenService,
  orgService,
  orgDAL,
  sessionIssuanceService,
  signupService
}: TAuthSignupDep) => {
  /*
   * Unified account completion for both email signup and SSO/OAuth alias verification.
   *
   * Shared: signup token validation, user lookup, org creation if no membership, session token issuance.
   *
   * Email: sets password + user profile, creates user account.
   * Alias: verifies email code against alias, marks alias + user flags as verified.
   */
  const completeAccount = async (dto: TCompleteAccountDTO) => {
    const appCfg = getConfig();

    // Step 1: Extract and validate the signup token
    const tokenValue = extractBearerToken(dto.authorization);
    const decodedToken = crypto.jwt().verify(tokenValue, appCfg.AUTH_SECRET) as AuthModeSignUpTokenPayload;

    if (decodedToken.authTokenType !== AuthTokenType.SIGNUP_TOKEN) {
      throw new UnauthorizedError({ message: "Invalid token" });
    }

    // Step 2: Find the user
    let user = await userDAL.findById(decodedToken.userId);

    // Step 3: Type-specific validation and user updates
    // All branches perform their expensive work (bcrypt hash / token validation) before
    // checking rejection conditions, so the response time is constant regardless of
    // whether the request is valid. This prevents timing-based user/alias enumeration.
    let authMethod: AuthMethod;
    let organizationId: string | undefined;
    let invitingOrgId: string | undefined;
    let isInvitedUser = false;
    if (dto.type === CompleteAccountType.Email) {
      // Determine rejection before hashing, but don't throw yet
      const shouldReject = !user || user.isAccepted || Boolean(decodedToken?.aliasId);

      // Always hash and run the breach lookup so their cost is incurred regardless of validity
      const [hashedPassword, isBreached] = await Promise.all([
        crypto.hashing().createHash(dto.password, appCfg.SALT_ROUNDS),
        isPasswordBreached(dto.password)
      ]);

      if (shouldReject) {
        throw new BadRequestError({ message: "Invalid token" });
      }

      if (isBreached) {
        throw createBreachedPasswordError();
      }

      const updatedUser = await authDAL.transaction(async (tx) => {
        const us = await signupService.within(sealKnexTransaction(tx)).completeEmailSignup({
          userId: user.id,
          firstName: dto.firstName,
          lastName: dto.lastName,
          hashedPassword
        });

        // Step 4: Check org membership — create org if self-signup with no existing membership
        const existingMemberships = await orgDAL.findMembership(
          {
            actorUserId: user.id,
            scope: AccessScope.Organization
          },
          { tx }
        );
        // Org creation is skipped whenever the user already belongs to an org at all. Attribution is
        // narrower: only a pending invitation means someone recruited them, since a signup can pick
        // up an `Accepted` membership of its own accord (the self-hosted default auth org).
        const pendingInviteMemberships = existingMemberships.filter(
          (membership) => membership.status === OrgMembershipStatus.Invited
        );
        isInvitedUser = pendingInviteMemberships.length > 0;
        invitingOrgId = resolveInvitingOrgId(pendingInviteMemberships, decodedToken.organizationId);
        if (!existingMemberships.length && dto.organizationName) {
          const org = await orgService.createOrganization(
            {
              userId: user.id,
              orgName: dto.organizationName
            },
            tx
          );

          organizationId = org.id;
        }

        return { ...us.toJSON(), hashedPassword: null };
      });
      user = updatedUser;
      authMethod = AuthMethod.EMAIL;
      // createOrganization ran inside the transaction above, so the seat sync and usage event wait for its commit.
      if (organizationId) {
        await usageMeteringService.syncSeats(organizationId);
        usageMeteringService.emit(organizationId, Meter.PamIdentities);
      }
    } else {
      // Alias verification
      const userAlias =
        decodedToken.aliasId && user?.id
          ? await userAliasDAL.findOne({
              id: decodedToken.aliasId,
              userId: user?.id
            })
          : null;

      // Determine rejection before token validation, but don't throw yet
      const shouldReject = !user || !decodedToken.aliasId || !userAlias;

      // Always validate the verification code so the bcrypt cost is incurred
      // Use dummy userId when rejecting so the work is still performed
      try {
        await oneTimeTokenService.consume({
          type: TokenType.TOKEN_EMAIL_VERIFICATION,
          userId: shouldReject ? DUMMY_USER_ID : user.id,
          code: dto.code
        });
      } catch {
        throw new BadRequestError({ message: "Invalid token" });
      }

      if (shouldReject) {
        throw new BadRequestError({ message: "Invalid token" });
      }

      // An invitee whose provider did not verify their email completes signup here instead of in
      // the email branch, so derive the same invite state. Only `Invited` counts: a signup can pick
      // up an `Accepted` membership of its own accord (the self-hosted default auth org), and the
      // rest of the codebase already treats `Invited` as what a pending invitation is.
      if (!user.isAccepted) {
        const pendingInviteMemberships = await orgDAL.findMembership({
          actorUserId: user.id,
          scope: AccessScope.Organization,
          status: OrgMembershipStatus.Invited
        });
        isInvitedUser = pendingInviteMemberships.length > 0;
        invitingOrgId = resolveInvitingOrgId(pendingInviteMemberships, decodedToken.organizationId);
      }

      user = await userDAL.transaction(async (tx) => {
        const confirmed = await signupService.within(sealKnexTransaction(tx)).confirmProviderSignup({
          userId: user.id,
          aliasId: userAlias.id,
          authMethod: decodedToken.authMethod
        });

        if (userAlias?.orgId) {
          await orgDAL.updateMembership(
            {
              actorUserId: user.id,
              scope: AccessScope.Organization,
              scopeOrgId: userAlias.orgId
            },
            {
              status: OrgMembershipStatus.Accepted
            },
            tx
          );
        }

        return confirmed.toJSON();
      });

      authMethod = decodedToken.authMethod;
    }

    // Step 5: Issue session tokens
    const tokens = await sessionIssuanceService.issueUserTokens({
      userId: user.id,
      ip: dto.ip,
      userAgent: dto.userAgent,
      authMethod,
      organizationId,
      issuingRootOrgId: decodedToken.issuingRootOrgId,
      idpMfaOrgId: decodedToken.idpMfaOrgId
    });

    return {
      user,
      accessToken: tokens.access,
      refreshToken: tokens.refresh,
      authMethod,
      organizationId,
      invitingOrgId,
      isInvitedUser
    };
  };

  return {
    completeAccount
  };
};
