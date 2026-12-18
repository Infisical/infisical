import { TUsers } from "@app/db/schemas";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { sendMailOrThrow, SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto";
import { logger } from "@app/lib/logger";

import { MfaPolicy, RECOVERY_CODE_MFA_ASSURANCE } from "../../models/mfa-policy";
import { TokenType } from "../../models/one-time-token";
import { User } from "../../models/user";
import { TUserStore } from "../dependencies";
import type { AuthModeMfaJwtTokenPayload } from "../helpers/token-payloads";
import { TMfaFactorService } from "../mfa-factors/service";
import { TMfaLockoutService } from "../mfa-lockout/service";
import { TOneTimeTokenService } from "../one-time-tokens/service";
import { TSessionIssuanceService, TUserTokens } from "../session-issuance/service";

export type TSignInMfaConfig = {
  // AUTH_SECRET: signs and verifies the sign-in MFA token.
  authSecret: string;
  // JWT_MFA_LIFETIME
  mfaTokenLifetime: string;
  isCloud: boolean;
};

export type TVerifyMfaTokenInput = {
  userId: string;
  mfaToken: string;
  mfaMethod: MfaMethod;
  allowedMfaMethods: MfaMethod[];
  mfaJwtToken: string;
  ip: string;
  userAgent: string;
  orgId?: string;
  isRecoveryCode?: boolean;
};

export type TMfaChallengeHolder = { userId: string; user: TUsers; orgId?: string; allowedMfaMethods: MfaMethod[] };

export type TOrgSelectionMfaInput = {
  user: User;
  rootOrgId: string;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  idpMfaOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  // Moving into another root org always asks again.
  hasOrgChanged: boolean;
};

export type TOrgSelectionMfa =
  | { challenge: { mfa: string; mfaMethod: MfaMethod } }
  | { challenge: null; mfaSatisfiedBy: "infisical" | "not-required" | "idp" };

// The MFA step of a sign-in: whether selecting an org raises a challenge, and answering it.
export type TSignInMfaService = {
  // Raises the challenge (the MFA token, and the email code when the page opens on email) when the root org's MFA
  // policy asks for one; otherwise says what stood in for it.
  challengeOrgSelection(input: TOrgSelectionMfaInput): Promise<TOrgSelectionMfa>;
  // The holder of a sign-in MFA token, for the MFA step's routes.
  authenticateMfaToken(token: string): Promise<TMfaChallengeHolder>;
  resendMfaToken(userId: string, allowedMfaMethods: MfaMethod[]): Promise<void>;
  verifyMfaToken(input: TVerifyMfaTokenInput): Promise<{ token: TUserTokens; user: TUsers }>;
};

export class SignInMfaService implements TSignInMfaService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly mfaFactorService: TMfaFactorService,
    private readonly mfaLockoutService: TMfaLockoutService,
    private readonly sessionIssuanceService: TSessionIssuanceService,
    private readonly organizationsService: TOrganizationsService,
    private readonly mailer: TDomainMailer,
    private readonly config: TSignInMfaConfig
  ) {}

  async challengeOrgSelection({
    user,
    rootOrgId,
    authMethod,
    issuingRootOrgId,
    idpMfaOrgId,
    isMfaVerified,
    mfaMethod,
    hasOrgChanged
  }: TOrgSelectionMfaInput): Promise<TOrgSelectionMfa> {
    const mfaPolicy = MfaPolicy.forOrg(await this.organizationsService.findRootMfaSettings(rootOrgId));
    const userRecord = user.toJSON();
    const allowedMfaMethods = mfaPolicy.allowedMethodsFor(userRecord);
    // Checked on every selection so turning the trust off applies at the next switch. While the org enforces MFA the
    // IdP's MFA waives the whole challenge, personal flag included: passing an enforced challenge turns personal MFA
    // on, so the two cannot be told apart. A session that proved a method this org no longer allows has to prove an
    // allowed one. The MFA policy belongs to the root org, so moving between a root org and its sub-orgs is not a
    // change of org.
    const shouldTriggerMfa = mfaPolicy.requiresChallenge({
      user: userRecord,
      authMethod,
      idpMfaOrgId,
      isMfaVerified,
      mfaMethod,
      hasOrgChanged
    });

    if (!shouldTriggerMfa) {
      return { challenge: null, mfaSatisfiedBy: mfaPolicy.satisfiedBy({ user: userRecord, authMethod, idpMfaOrgId }) };
    }

    user.assertNotLockedForSignIn();
    const enrolledMethods = await this.mfaFactorService.getEnrolledMethods(userRecord);
    const { challengeMethod } = MfaPolicy.resolveChallenge({
      allowedMethods: allowedMfaMethods,
      enrolledMethods,
      preferredMethod: user.selectedMfaMethod
    });
    const requiredMfaMethod =
      challengeMethod ?? allowedMfaMethods.find((method) => method !== MfaMethod.EMAIL) ?? MfaMethod.EMAIL;
    const mfa = await this.issueMfaChallenge({
      user,
      authMethod,
      initialMfaMethod: requiredMfaMethod,
      allowedMfaMethods,
      organizationId: rootOrgId,
      issuingRootOrgId,
      idpMfaOrgId
    });
    return { challenge: { mfa, mfaMethod: requiredMfaMethod } };
  }

  async authenticateMfaToken(token: string): Promise<TMfaChallengeHolder> {
    const decodedToken = crypto.jwt().verify(token, this.config.authSecret) as AuthModeMfaJwtTokenPayload;
    if (decodedToken.authTokenType !== AuthTokenType.MFA_TOKEN) {
      throw new AuthenticationRefusedError({ message: "Unauthorized access" });
    }
    const user = await this.userStore.findById(decodedToken.userId);
    if (!user) throw new AuthenticationRefusedError({ message: "Unauthorized access" });
    return {
      userId: user.id,
      user: user.toJSON(),
      orgId: decodedToken.organizationId,
      allowedMfaMethods: decodedToken.allowedMfaMethods
    };
  }

  async resendMfaToken(userId: string, allowedMfaMethods: MfaMethod[]) {
    if (!allowedMfaMethods.includes(MfaMethod.EMAIL)) {
      throw new RuleViolationError({ message: "Email codes are not an allowed MFA method for this organization" });
    }
    const user = await this.userStore.findById(userId);
    if (!user || !user.email) return;
    user.assertNotLockedForSignIn();
    await this.sendMfaCode(user.id, user.email);
  }

  async verifyMfaToken({
    userId,
    mfaToken,
    mfaMethod,
    allowedMfaMethods,
    mfaJwtToken,
    ip,
    userAgent,
    orgId,
    isRecoveryCode = false
  }: TVerifyMfaTokenInput) {
    const accountDeleted = () =>
      new AuthenticationRefusedError({ message: "This account no longer exists. Sign in again." });
    const user = await this.userStore.findById(userId);
    if (!user) throw accountDeleted();

    try {
      user.assertNotLockedForSignIn();
      // Recovery codes are account-level and stand in for whichever factor the org requires.
      if (isRecoveryCode) {
        await this.mfaFactorService.consumeRecoveryCode({ userId, recoveryCode: mfaToken });
      } else if (!allowedMfaMethods.includes(mfaMethod)) {
        throw new RuleViolationError({ message: `Invalid MFA method. Use one of: ${allowedMfaMethods.join(", ")}.` });
      } else if (mfaMethod === MfaMethod.EMAIL) {
        await this.oneTimeTokenService.consume({ type: TokenType.TOKEN_EMAIL_MFA, userId, code: mfaToken });
      } else if (mfaMethod === MfaMethod.TOTP) {
        if (mfaToken.length !== 6) throw new RuleViolationError({ message: "Please use a valid TOTP code." });
        await this.mfaFactorService.verifyTotp({ userId, totp: mfaToken });
      } else if (mfaMethod === MfaMethod.WEBAUTHN) {
        if (!mfaToken) throw new RuleViolationError({ message: "WebAuthn session token is required" });
        await this.oneTimeTokenService.consume({ type: TokenType.TOKEN_WEBAUTHN_SESSION, userId, code: mfaToken });
      }
    } catch (error) {
      // Having no recovery codes isn't a wrong guess, so it doesn't count towards the lock.
      if (isRecoveryCode && error instanceof EntityNotFoundError) {
        throw new RuleViolationError({
          message: "No recovery codes are configured for this account. Please use another MFA method."
        });
      }
      await this.mfaLockoutService.handleFailedMfaAttempt(userId);
      throw error;
    }

    const decodedToken = crypto.jwt().verify(mfaJwtToken, this.config.authSecret) as AuthModeMfaJwtTokenPayload;

    const verifiedUser = await this.userStore.findById(userId);
    if (!verifiedUser) throw accountDeleted();

    await this.mfaLockoutService.resetMfaLockStatus(userId);

    const token = await this.sessionIssuanceService.issueUserTokens({
      userId: user.id,
      ip,
      userAgent,
      organizationId: orgId,
      authMethod: decodedToken.authMethod,
      issuingRootOrgId: decodedToken.issuingRootOrgId,
      isMfaVerified: true,
      mfaMethod,
      idpMfaOrgId: decodedToken.idpMfaOrgId
    });

    // Opens the grace window for this session only, so MFA management isn't prompted again right after the sign-in,
    // recovery codes included: that is what lets a user with a lost factor still manage their MFA.
    await this.mfaLockoutService.recordRecentMfaAuth(
      user.id,
      token.tokenVersionId,
      isRecoveryCode ? RECOVERY_CODE_MFA_ASSURANCE : mfaMethod
    );

    if (isRecoveryCode && verifiedUser.email) {
      await this.mailer
        .sendMail({
          template: SmtpTemplates.MfaRecoveryCodeUsed,
          subjectLine: "A recovery code was used to sign in to your Infisical account",
          recipients: [verifiedUser.email],
          substitutions: { email: verifiedUser.email, timestamp: new Date().toString(), ip, userAgent }
        })
        .catch((error) => logger.error(error, "Failed to send MFA recovery code used email"));
    }

    return { token, user: { ...verifiedUser.toJSON(), hashedPassword: null } };
  }

  private async sendMfaCode(userId: string, email: string) {
    const code = await this.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId });
    await sendMailOrThrow(
      this.mailer,
      {
        template: SmtpTemplates.EmailMfa,
        subjectLine: "Infisical MFA code",
        recipients: [email],
        substitutions: { code, challengeFor: "sign-in", preview: "Sign-in attempt requires further verification." }
      },
      { isCloud: this.config.isCloud }
    );
  }

  private async issueMfaChallenge({
    user,
    authMethod,
    organizationId,
    issuingRootOrgId,
    initialMfaMethod,
    allowedMfaMethods,
    idpMfaOrgId
  }: {
    user: User;
    authMethod: AuthMethod;
    organizationId?: string;
    issuingRootOrgId?: string;
    // The method the sign-in page opens on.
    initialMfaMethod: MfaMethod;
    allowedMfaMethods: MfaMethod[];
    idpMfaOrgId?: string;
  }) {
    const mfaToken = crypto.jwt().sign(
      {
        authMethod,
        authTokenType: AuthTokenType.MFA_TOKEN,
        userId: user.id,
        organizationId,
        issuingRootOrgId,
        email: user.email,
        allowedMfaMethods,
        idpMfaOrgId
      },
      this.config.authSecret,
      { expiresIn: this.config.mfaTokenLifetime }
    );
    if (initialMfaMethod === MfaMethod.EMAIL && user.email) await this.sendMfaCode(user.id, user.email);
    return mfaToken;
  }
}
