import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TUsers } from "@app/db/schemas";
import { SignUpRefusal, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import {
  TOneTimeTokenService,
  TokenType,
  TSignInService,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod, ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, DatabaseError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";

import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TOrgDALFactory } from "../org/org-dal";
import { getDefaultOrgMembershipRole } from "../org/org-role-fns";
import { SmtpTemplates, TSmtpService } from "../smtp/smtp-service";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { ensureSsoAccountVerified, isStaleSsoAlias } from "../user-alias/user-alias-fns";
import { TUserDALFactory } from "../user/user-dal";
import { assertOAuthLoginMethodEnabled, isOAuthLoginMethodDisabled, OAuthAuthMethod } from "./auth-fns";
import { TOauthLoginDTO } from "./auth-login-type";

type TAuthLoginServiceFactoryDep = {
  instanceConfigService: TInstanceConfigService;
  userDAL: TUserDALFactory;
  userAliasDAL: Pick<TUserAliasDALFactory, "findOne" | "create" | "updateById">;
  orgDAL: TOrgDALFactory;
  oneTimeTokenService: Pick<TOneTimeTokenService, "issue">;
  smtpService: TSmtpService;
  membershipUserDAL: TMembershipUserDALFactory;
  membershipRoleDAL: TMembershipRoleDALFactory;
  signInService: Pick<TSignInService, "issueProviderSession">;
};

export type TAuthLoginFactory = ReturnType<typeof authLoginServiceFactory>;
export const authLoginServiceFactory = ({
  instanceConfigService,
  userDAL,
  userAliasDAL,
  oneTimeTokenService,
  smtpService,
  orgDAL,
  membershipUserDAL,
  membershipRoleDAL,
  signInService
}: TAuthLoginServiceFactoryDep) => {
  /*
   * OAuth2 login for google,github, and other oauth2 provider
   * */
  const authMethodToAliasType = (method: AuthMethod): UserAliasType => {
    switch (method) {
      case AuthMethod.GOOGLE:
        return UserAliasType.GOOGLE;
      case AuthMethod.GITHUB:
        return UserAliasType.GITHUB;
      case AuthMethod.GITLAB:
        return UserAliasType.GITLAB;
      default:
        throw new BadRequestError({ message: `Unsupported OAuth auth method: ${method}` });
    }
  };

  const oauth2Login = async ({
    email,
    firstName,
    lastName,
    authMethod,
    callbackPort,
    orgSlug,
    providerUserId,
    isEmailVerifiedByProvider,
    ip,
    userAgent
  }: TOauthLoginDTO) => {
    const aliasType = authMethodToAliasType(authMethod);
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);
    // A disposable address never creates or renames an account, and verifies only an account already on it.
    const isDisposableAddress = isDisposableEmail(sanitizedEmail);

    // Step 1: Look up user by provider alias (stable, immutable ID)
    let user: TUsers | undefined;
    let isNewAlias = false;
    let existingAlias = await userAliasDAL.findOne({ externalId: providerUserId, aliasType });
    if (existingAlias) {
      user = await userDAL.findById(existingAlias.userId);
    }

    // Step 2: Fall back to email lookup for existing users without an alias yet
    if (!user) {
      user = await userDAL.findOne({ username: sanitizedEmail });
      if (user) {
        isNewAlias = true;
      }
    }

    // Captured before any mutation so we can tell whether this login is what completed the
    // user's signup (used by the caller to fire signup telemetry exactly once per account).
    const wasUserAcceptedBeforeLogin = Boolean(user?.isAccepted);

    // Mirror complete-account's invite detection: a not-yet-accepted user who already holds a
    // pending invitation was invited (the inviter created it), versus an organic signup that has
    // none. Only meaningful when this login completes the signup, so skip the read for accepted
    // users.
    const wasInvited =
      !wasUserAcceptedBeforeLogin && user
        ? (
            await orgDAL.findMembership({
              actorUserId: user.id,
              scope: AccessScope.Organization,
              status: OrgMembershipStatus.Invited
            })
          ).length > 0
        : false;

    const loginPolicy = await instanceConfigService.getLoginPolicy();
    const { defaultAuthOrgId } = loginPolicy;

    const oauthAuthMethod = authMethod as OAuthAuthMethod;
    let canBypassDisabledLoginMethod = false;

    if (user && isOAuthLoginMethodDisabled(oauthAuthMethod, loginPolicy)) {
      // Existing organization admins retain access to prevent account lockout.
      const userOrgs = await orgDAL.findAllOrgsByUserId(user.id);
      canBypassDisabledLoginMethod = userOrgs.some((org) => org.userRole === OrgMembershipRole.Admin);
    }

    assertOAuthLoginMethodEnabled({
      authMethod: oauthAuthMethod,
      loginPolicy,
      canBypass: canBypassDisabledLoginMethod
    });

    const appCfg = getConfig();

    let orgId = "";
    let orgName: undefined | string;
    if (!user) {
      // Create a new user based on oAuth
      const signUpRefusal = (await instanceConfigService.getSignUpPolicy()).refusalFor(email);
      if (signUpRefusal === SignUpRefusal.Closed) {
        throw new BadRequestError({ message: "Sign up disabled", name: "Oauth 2 login" });
      }
      if (signUpRefusal === SignUpRefusal.DomainNotAllowed) {
        throw new BadRequestError({
          message: `Email with a domain (@${email.split("@")[1]}) is not supported`,
          name: "Oauth 2 login"
        });
      }

      if (isDisposableAddress)
        throw new BadRequestError({
          message: `Email address '${sanitizedEmail}' is from a disposable email provider. Sign in with an account that uses a different email address.`,
          name: "Oauth 2 login"
        });

      user = await userDAL.transaction(async (tx) => {
        const newUser = await userDAL.create(
          {
            username: sanitizedEmail,
            email: sanitizedEmail,
            // when the provider already verified the email we skip our own verification step
            // and complete the signup immediately (same as the SAML/OIDC enforced flow)
            isEmailVerified: isEmailVerifiedByProvider,
            isAccepted: isEmailVerifiedByProvider,
            ...(authMethod === AuthMethod.GOOGLE && { isGoogleVerified: isEmailVerifiedByProvider }),
            ...(authMethod === AuthMethod.GITHUB && { isGitHubVerified: isEmailVerifiedByProvider }),
            ...(authMethod === AuthMethod.GITLAB && { isGitLabVerified: isEmailVerifiedByProvider }),
            firstName,
            lastName,
            authMethods: [authMethod],
            isGhost: false
          },
          tx
        );

        if (authMethod === AuthMethod.GITHUB && defaultAuthOrgId && !appCfg.isCloud) {
          const defaultOrg = await requestMemoize(requestMemoKeys.orgFindOrgById(defaultAuthOrgId), () =>
            orgDAL.findOrgById(defaultAuthOrgId as string)
          );
          if (!defaultOrg) {
            throw new BadRequestError({
              message: `Failed to find default organization with ID ${defaultAuthOrgId}`
            });
          }
          orgId = defaultOrg.id;
          const existingMembership = await membershipUserDAL.findOne({
            actorUserId: newUser.id,
            scopeOrgId: orgId,
            scope: AccessScope.Organization
          });

          if (!existingMembership) {
            const { role, roleId } = await getDefaultOrgMembershipRole(defaultOrg.defaultMembershipRole);

            const membership = await membershipUserDAL.create(
              {
                actorUserId: newUser.id,
                inviteEmail: sanitizedEmail,
                scopeOrgId: orgId,
                scope: AccessScope.Organization,
                status: OrgMembershipStatus.Accepted,
                isActive: true
              },
              tx
            );
            await membershipRoleDAL.create(
              {
                membershipId: membership.id,
                role,
                customRoleId: roleId
              },
              tx
            );
          }
        }

        existingAlias = await userAliasDAL.create(
          {
            userId: newUser.id,
            aliasType,
            externalId: providerUserId,
            emails: [sanitizedEmail],
            orgId: orgId || null,
            isEmailVerified: isEmailVerifiedByProvider
          },
          tx
        );

        return newUser;
      });
    } else {
      // Whether this login is trusted to mutate the matched account (link an auth method, overwrite
      // profile names, change the email / verified flags). The account was resolved either by a
      // stable provider alias (isNewAlias === false) or by an unverified email fallback (true):
      //  - alias match: trusted only when the alias is not stale AND control of the email is proven
      //    in this login, i.e. the alias is already verified or the provider verified the asserted
      //    email. A still-unverified alias is NOT trusted on a matching email alone: an attacker can
      //    plant such an alias (email-fallback backfill) under their own externalId for the victim's
      //    email, and knowing the email is not proof of owning it. (Stale = still-unverified and the
      //    asserted email matches none of the account's known emails; even a provider-verified email
      //    proves only that the caller owns *that* email, not the aliased account, so a stale alias
      //    must never mutate it.)
      //  - email-fallback match: the asserted email IS the account's username, so trust it only when
      //    the provider verified that email; an unverified assertion doesn't prove control of it.
      const isTrustedForAccount =
        existingAlias && !isNewAlias
          ? !isStaleSsoAlias({ user, userAlias: existingAlias, assertedEmail: sanitizedEmail }) &&
            (existingAlias.isEmailVerified || isEmailVerifiedByProvider)
          : isEmailVerifiedByProvider;

      const isLinkingRequired = !user?.authMethods?.includes(authMethod);
      if (isLinkingRequired && isTrustedForAccount) {
        // we update the names here because upon org invitation, the names are set to be NULL
        // if user is signing up with SSO after invitation, their names should be set based on their SSO profile
        user = await userDAL.updateById(user.id, {
          authMethods: [...(user.authMethods || []), authMethod],
          firstName,
          lastName,
          // trust the provider's verification of the email when linking a new SSO method
          ...(authMethod === AuthMethod.GOOGLE && { isGoogleVerified: isEmailVerifiedByProvider }),
          ...(authMethod === AuthMethod.GITHUB && { isGitHubVerified: isEmailVerifiedByProvider }),
          ...(authMethod === AuthMethod.GITLAB && { isGitLabVerified: isEmailVerifiedByProvider })
        });
      }

      // A provider-driven email change renames the account and marks the alias verified, so only do
      // it for a trusted login (see isTrustedForAccount above). For a stale alias this is skipped,
      // letting the stale-alias guard below decline promotion and fall through to the email-
      // verification flow (no session). With existingAlias set, isTrustedForAccount requires the
      // alias to be non-stale AND already verified or provider-verified in this login.
      if (existingAlias && user.email !== sanitizedEmail && isTrustedForAccount && !isDisposableAddress) {
        const conflictingUser = await userDAL.findOne({ username: sanitizedEmail });
        if (conflictingUser && conflictingUser.id !== user.id) {
          throw new BadRequestError({
            message:
              "Unable to complete login: the email associated with your SSO account is already in use by another Infisical user.",
            name: "Oauth 2 login"
          });
        }

        user = await userDAL.transaction(async (tx) => {
          const updatedUser = await userDAL.updateById(
            user!.id,
            {
              username: sanitizedEmail,
              email: sanitizedEmail,
              // the email changed at the provider: trust the provider's verification of the new
              // email for the current method, and preserve the other providers' statuses
              isGitHubVerified: authMethod === AuthMethod.GITHUB ? isEmailVerifiedByProvider : user?.isGitHubVerified,
              isGoogleVerified: authMethod === AuthMethod.GOOGLE ? isEmailVerifiedByProvider : user?.isGoogleVerified,
              isGitLabVerified: authMethod === AuthMethod.GITLAB ? isEmailVerifiedByProvider : user?.isGitLabVerified
            },
            tx
          );

          existingAlias = await userAliasDAL.updateById(
            existingAlias.id,
            {
              emails: [sanitizedEmail],
              isEmailVerified: isEmailVerifiedByProvider
            },
            tx
          );

          return updatedUser;
        });
      }
    }

    if (!orgId && orgSlug) {
      const org = await orgDAL.findOrgBySlug(orgSlug);

      if (org) {
        // checks for the membership and only sets the orgId / orgName if the user is a member of the specified org (direct or via group)
        const orgMembership = await orgDAL.findEffectiveOrgMembership({
          actorType: ActorType.USER,
          actorId: user.id,
          orgId: org.id,
          status: OrgMembershipStatus.Accepted
        });

        if (orgMembership?.isActive) {
          orgId = org.id;
          orgName = org.name;
        }
      }
    }

    // Promote an as-yet-unverified alias ONLY when the provider attests the email in THIS login. The
    // account-level isXVerified flag is per account, not per provider-identity, so it must not promote
    // an unverified alias: an attacker can plant an unverified alias (email-fallback backfill) for the
    // victim's email under their own externalId, and inheriting the flag on a later login would mint a
    // session as the victim. An already-verified alias stays trusted via existingAlias.isEmailVerified.
    const isAliasVerified =
      isEmailVerifiedByProvider &&
      (!isDisposableAddress || sanitizeEmail(user.email || user.username) === sanitizedEmail);
    // Self-healing backfill: create alias for existing users found by email fallback
    if (isNewAlias) {
      try {
        existingAlias = await userAliasDAL.create({
          userId: user.id,
          aliasType,
          externalId: providerUserId,
          emails: [sanitizedEmail],
          isEmailVerified: isAliasVerified
        });
      } catch (err) {
        // Duplicate key error from the unique index (race condition: concurrent login already
        // created the alias), so recover the existing row instead
        if (err instanceof DatabaseError && (err.error as { code: string })?.code === "23505") {
          logger.warn(`OAuth alias backfill for user ${user.id} skipped: alias already exists`);
          const recoveredAlias = await userAliasDAL.findOne({ externalId: providerUserId, aliasType });
          if (!recoveredAlias || recoveredAlias.userId !== user.id) {
            throw new BadRequestError({ message: "Unable to complete login; please retry.", name: "Oauth 2 login" });
          }
          existingAlias = recoveredAlias;
        } else {
          throw err;
        }
      }
    }

    // Provider attested the email (or it was verified previously): promote the user + alias to
    // verified/accepted so a real session is issued, exactly like the SAML/OIDC enforced flow.
    // The alias.isEmailVerified term also heals the legacy "alias verified but user never
    // accepted" state, which would otherwise dead-end (no code is ever issued for it below).
    if (existingAlias && (isAliasVerified || existingAlias.isEmailVerified)) {
      ({ user, userAlias: existingAlias } = await ensureSsoAccountVerified({
        user,
        userAlias: existingAlias,
        assertedEmail: sanitizedEmail,
        userDAL,
        userAliasDAL
      }));
    }

    // Send verification email for OAuth providers that haven't verified the user's email
    if (user.email && existingAlias && !existingAlias.isEmailVerified) {
      const verificationCode = await oneTimeTokenService.issue({
        type: TokenType.TOKEN_EMAIL_VERIFICATION,
        userId: user.id,
        aliasId: existingAlias.id
      });

      await smtpService.sendMail({
        template: SmtpTemplates.EmailVerification,
        subjectLine: `Infisical confirmation code: ${verificationCode}`,
        recipients: [user.email],
        substitutions: {
          code: verificationCode
        }
      });
    }

    const callbackResult = await signInService.issueProviderSession({
      user,
      authMethod,
      // alias-based on purpose: if the promotion above was declined (stale alias) we must fall
      // back to the signup/verification flow rather than mint a session off a user-level flag
      isEmailVerified: Boolean(existingAlias?.isEmailVerified),
      aliasId: existingAlias?.id,
      ip,
      userAgent,
      organizationId: orgId || undefined,
      callbackPort
    });

    // True when this login is the one that completed the account (fresh provider-verified
    // signup, resumed signup, or an invited user's first verified OAuth login); the caller
    // uses it to fire signup telemetry that complete-account would otherwise have sent.
    const didCompleteSignup = !wasUserAcceptedBeforeLogin && Boolean(user.isAccepted);

    return {
      ...callbackResult,
      user: { ...user, hashedPassword: null },
      didCompleteSignup,
      // meaningful only alongside didCompleteSignup: tags the completed signup as an invite
      wasInvited,
      authMethod,
      orgId,
      orgName
    };
  };

  return {
    oauth2Login
  };
};
