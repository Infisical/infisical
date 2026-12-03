import { AccessScope, OrgMembershipStatus, TSignupOnboardingResponsesUpdate } from "@app/db/schemas";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import type { TSignInService } from "@app/domains/platform/user-accounts/ce/module";
import {
  EmailDispatchPurpose,
  TCaptchaService,
  TEmailDispatchService,
  TOneTimeTokenService,
  TokenType
} from "@app/domains/platform/user-accounts/ce/module";
import { TEmailDomainDALFactory } from "@app/ee/services/email-domain/email-domain-dal";
import { findOrgIdByVerifiedDomain } from "@app/ee/services/email-domain/email-domain-fns";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import {
  EmailDispatchAddressForm,
  EmailDispatchDimension,
  emailDispatchDistinctCounter,
  EmailDispatchMailboxProvider,
  EmailDispatchOutcome,
  EmailDispatchPurpose as EmailDispatchMetricPurpose,
  emailDispatchRequestCounter
} from "@app/lib/telemetry/metrics";
import { isAliasedEmail, isDisposableEmail, normalizeEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import { createBreachedPasswordError, isPasswordBreached } from "@app/lib/validator/breached-password";

import { TOrgDALFactory } from "../org/org-dal";
import { TOrgServiceFactory } from "../org/org-service";
import { SmtpTemplates, throwIfSmtpError, TSmtpService } from "../smtp/smtp-service";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { TUserDALFactory } from "../user/user-dal";
import { TAuthDALFactory } from "./auth-dal";
import { extractBearerToken, resolveInvitingOrgId } from "./auth-fns";
import { TSignupOnboardingResponseDALFactory } from "./auth-signup-onboarding-dal";
import { CompleteAccountType, TCompleteAccountDTO, TRecordSignupOnboardingDTO } from "./auth-signup-type";
import { AuthModeSignUpTokenPayload } from "./auth-type";

type TAuthSignupDep = {
  authDAL: TAuthDALFactory;
  userDAL: TUserDALFactory;
  userAliasDAL: Pick<TUserAliasDALFactory, "findOne" | "updateById">;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  orgDAL: TOrgDALFactory;
  oneTimeTokenService: Pick<TOneTimeTokenService, "consume" | "issueEmailSignupOtp" | "consumeEmailSignupOtp">;
  smtpService: TSmtpService;
  signInService: Pick<TSignInService, "issueUserTokens">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
  signupOnboardingResponseDAL: Pick<TSignupOnboardingResponseDALFactory, "upsert">;
  captchaService: Pick<TCaptchaService, "verifyPublicEmailCaptcha">;
  emailDispatchGuard: TEmailDispatchService;
  usageMeteringService: TUsageMeteringService;
};

const DUMMY_USER_ID = "00000000-0000-0000-0000-000000000000";

const signupTrafficAttributes = (email: string) => ({
  "email_dispatch.purpose": EmailDispatchMetricPurpose.SIGNUP,
  "email_dispatch.mailbox_provider": normalizeEmail(email).endsWith("@gmail.com")
    ? EmailDispatchMailboxProvider.GOOGLE
    : EmailDispatchMailboxProvider.OTHER,
  "email_dispatch.address_form": isAliasedEmail(email)
    ? EmailDispatchAddressForm.ALIASED
    : EmailDispatchAddressForm.CANONICAL
});

export type TAuthSignupFactory = ReturnType<typeof authSignupServiceFactory>;
export const authSignupServiceFactory = ({
  usageMeteringService,
  authDAL,
  userDAL,
  userAliasDAL,
  oneTimeTokenService,
  smtpService,
  orgService,
  orgDAL,
  signInService,
  emailDomainDAL,
  signupOnboardingResponseDAL,
  captchaService,
  emailDispatchGuard
}: TAuthSignupDep) => {
  // First step of signup to send OTP email
  const beginEmailSignupProcess = async ({
    email,
    ip,
    captchaToken
  }: {
    email: string;
    ip: string;
    captchaToken?: string;
  }): Promise<{ cooldownSeconds: number }> => {
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);

    const trafficAttributes = signupTrafficAttributes(sanitizedEmail);

    try {
      await captchaService.verifyPublicEmailCaptcha(captchaToken);
    } catch (err) {
      emailDispatchRequestCounter.add(1, {
        ...trafficAttributes,
        "email_dispatch.outcome": EmailDispatchOutcome.CAPTCHA_REJECTED
      });
      throw err;
    }

    const isEmailInvalid = isDisposableEmail(sanitizedEmail);
    if (isEmailInvalid) {
      throw new BadRequestError({ message: "Disposable email addresses cannot be used to sign up" });
    }

    const { emailHash, mailboxHash, cooldownSeconds } = await emailDispatchGuard.checkMailboxCooldown({
      purpose: EmailDispatchPurpose.Signup,
      email: sanitizedEmail
    });

    const { isNewSource, isNewMailbox } = await emailDispatchGuard.probeTraffic({
      purpose: EmailDispatchPurpose.Signup,
      mailboxHash,
      ip
    });
    if (isNewSource)
      emailDispatchDistinctCounter.add(1, {
        "email_dispatch.purpose": EmailDispatchMetricPurpose.SIGNUP,
        "email_dispatch.dimension": EmailDispatchDimension.SOURCE
      });
    if (isNewMailbox)
      emailDispatchDistinctCounter.add(1, {
        "email_dispatch.purpose": EmailDispatchMetricPurpose.SIGNUP,
        "email_dispatch.dimension": EmailDispatchDimension.MAILBOX
      });

    // Block email/password signup for domains owned by an org that enforces SSO. The org's verified
    // domain + IdP are authoritative, so allowing a competing password account would reopen an
    // account-takeover vector. Domain ownership isn't secret, so surfacing this is acceptable.
    const emailDomain = sanitizedEmail.split("@")?.[1];
    if (emailDomain) {
      const verifiedDomain = await findOrgIdByVerifiedDomain({ domain: emailDomain, emailDomainDAL });
      if (verifiedDomain?.orgId) {
        const org = await orgDAL.findById(verifiedDomain.orgId);
        if (org?.authEnforced) {
          throw new BadRequestError({
            message:
              "Your organization requires single sign-on. Please sign in through your identity provider instead of email and password."
          });
        }
      }
    }

    await emailDispatchGuard.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });

    // Case sensitive email resolution
    const existingUser = await userDAL.findOne({ username: sanitizedEmail });

    if (!(await emailDispatchGuard.consumeMailboxAllowance({ purpose: EmailDispatchPurpose.Signup, mailboxHash }))) {
      emailDispatchRequestCounter.add(1, {
        ...trafficAttributes,
        "email_dispatch.outcome": EmailDispatchOutcome.MAILBOX_CAPPED
      });
      return { cooldownSeconds };
    }

    if (existingUser?.isAccepted) {
      // Send informational email for existing accounts instead of throwing error to prevent user enumeration vulnerability
      const appCfg = getConfig();
      await smtpService
        .sendMail({
          template: SmtpTemplates.SignupExistingAccount,
          subjectLine: "Sign-up Request for Your Infisical Account",
          recipients: [sanitizedEmail],
          substitutions: {
            email: sanitizedEmail,
            loginUrl: `${appCfg.SITE_URL}/login`,
            resetPasswordUrl: `${appCfg.SITE_URL}/account-recovery`
          }
        })
        .catch((err) =>
          logger.error(err, "Failed to send existing account email — swallowing to prevent user enumeration")
        );
      emailDispatchRequestCounter.add(1, {
        ...trafficAttributes,
        "email_dispatch.outcome": EmailDispatchOutcome.EXISTING_ACCOUNT
      });
      return { cooldownSeconds };
    }

    const token = await oneTimeTokenService.issueEmailSignupOtp(emailHash);

    await smtpService
      .sendMail({
        template: SmtpTemplates.SignupEmailVerification,
        subjectLine: `Infisical confirmation code: ${token}`,
        recipients: [sanitizedEmail],
        substitutions: {
          code: token
        }
      })
      .catch((err) => throwIfSmtpError(err, "Failed to send signup verification email"));

    emailDispatchRequestCounter.add(1, { ...trafficAttributes, "email_dispatch.outcome": EmailDispatchOutcome.SENT });

    return { cooldownSeconds };
  };

  const verifyEmailSignup = async (email: string, code: string) => {
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);

    await oneTimeTokenService.consumeEmailSignupOtp(sanitizedEmail, code);
    await emailDispatchGuard.clearMailboxThrottle({
      purpose: EmailDispatchPurpose.Signup,
      mailboxHash: emailDispatchGuard.hashAddress(sanitizedEmail).mailboxHash
    });

    // Only create (or recover) the user after the OTP has been verified.
    let user = await userDAL.findOne({ username: sanitizedEmail });
    if (!user) {
      user = await userDAL.create({
        authMethods: [AuthMethod.EMAIL],
        username: sanitizedEmail,
        email: sanitizedEmail,
        isGhost: false,
        isEmailVerified: true
      });
    } else if (!user.isAccepted) {
      // Migration path: pre-user created by the old flow before this refactor.
      await userDAL.updateById(user.id, { isEmailVerified: true });
      user = { ...user, isEmailVerified: true };
    } else {
      // isAccepted guard should have been caught in beginEmailSignupProcess, but defend here too.
      throw new Error("Invalid or expired verification request");
    }

    const appCfg = getConfig();
    const jwtToken = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.SIGNUP_TOKEN,
        userId: user.id.toString()
      },
      appCfg.AUTH_SECRET,
      { expiresIn: appCfg.JWT_SIGNUP_LIFETIME }
    );

    return { user, token: jwtToken };
  };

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
        const us = await userDAL.updateById(
          user.id,
          { firstName: dto.firstName, lastName: dto.lastName, isAccepted: true, hashedPassword },
          tx
        );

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

        return { ...us, hashedPassword: null };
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

      // Update user-level verification flags based on auth method
      const userUpdates: Record<string, boolean> = { isEmailVerified: true };
      if (decodedToken.authMethod === AuthMethod.GOOGLE) {
        userUpdates.isGoogleVerified = true;
      } else if (decodedToken.authMethod === AuthMethod.GITHUB) {
        userUpdates.isGitHubVerified = true;
      } else if (decodedToken.authMethod === AuthMethod.GITLAB) {
        userUpdates.isGitLabVerified = true;
      }
      if (!user.isAccepted) {
        userUpdates.isAccepted = true;
      }

      user = await userDAL.transaction(async (tx) => {
        // Mark alias as verified
        await userAliasDAL.updateById(userAlias.id, { isEmailVerified: true }, tx);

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

        const el = await userDAL.updateById(user.id, userUpdates, tx);
        return el;
      });

      authMethod = decodedToken.authMethod;
    }

    // Step 5: Issue session tokens
    const tokens = await signInService.issueUserTokens({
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

  const recordOnboardingResponse = async ({
    userId,
    orgId,
    selectedProducts,
    launchDestination,
    attributionSource
  }: TRecordSignupOnboardingDTO) => {
    const answers: TSignupOnboardingResponsesUpdate = {};
    if (selectedProducts) {
      answers.selectedProducts = selectedProducts;
      answers.isExploring = selectedProducts.length === 0;
    }
    if (launchDestination) answers.launchDestination = launchDestination;
    if (attributionSource) answers.attributionSource = attributionSource;
    if (!Object.keys(answers).length) return;

    // Answers arrive across separate requests; merge them into one row per signup.
    await signupOnboardingResponseDAL.upsert(
      [{ userId, orgId, ...answers }],
      ["userId", "orgId"],
      undefined,
      Object.keys(answers) as (keyof TSignupOnboardingResponsesUpdate)[]
    );
  };

  return {
    beginEmailSignupProcess,
    verifyEmailSignup,
    completeAccount,
    recordOnboardingResponse
  };
};
