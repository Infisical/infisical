import { AccessScope, OrgMembershipRole, TUsers } from "@app/db/schemas";
import { Actor, TActorContextBase } from "@app/domains/lib/actor-context";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { sendMailOrThrow, SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TAuditLogActorRecord } from "@app/domains/platform/audit-log/ce/module";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { NotificationType, TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import {
  FOREIGN_SSO_SESSION_ERROR_NAME,
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { ActorType, AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { TUserPrincipal } from "@app/lib/auth/principal";
import { crypto, generateSrpServerKey } from "@app/lib/crypto";
import { getMinExpiresIn, removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric
} from "@app/lib/telemetry/metrics";
import { sanitizeEmail } from "@app/lib/validator";
import type { AuthModeMfaJwtTokenPayload, TProviderAuthCallback } from "@app/services/auth/auth-type";
import { ProviderAuthResult } from "@app/services/auth/auth-type";
import type { TIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

import { MfaPolicy, RECOVERY_CODE_MFA_ASSURANCE } from "../../models/mfa-policy";
import { TokenType } from "../../models/one-time-token";
import { SsoSessionIssuer } from "../../models/sso-session-issuer";
import { User } from "../../models/user";
import { TCaptchaService } from "../captcha/service";
import { TGoogleSsoLogins, TUserStore } from "../dependencies";
import { TMfaFactorService } from "../mfa-factors/service";
import { TMfaLockoutService } from "../mfa-lockout/service";
import { TOneTimeTokenService } from "../one-time-tokens/service";
import { TSessionService } from "../sessions/service";
import { AuditedSignInRefusal, TSignInAudit } from "./sign-in-audit";

export { AuditedSignInRefusal };
export type { TSignInAudit };

export type TSignInConfig = {
  // AUTH_SECRET: signs the session, MFA and signup tokens.
  authSecret: string;
  // JWT_AUTH_LIFETIME, capped by the org's own session lifetime.
  accessTokenLifetime: string;
  // JWT_REFRESH_LIFETIME, for a refresh token not scoped to an org.
  refreshTokenLifetime: string;
  // JWT_MFA_LIFETIME
  mfaTokenLifetime: string;
  // JWT_SIGNUP_LIFETIME
  signupTokenLifetime: string;
  siteUrl?: string;
  isCloud: boolean;
  // OTEL_TELEMETRY_COLLECTION_ENABLED: the per-user sign-in attempt counter.
  isTelemetryEnabled: boolean;
};

export type TUserTokens = { access: string; refresh: string; tokenVersionId: string };

export type TIssueUserTokensInput = {
  userId: string;
  ip: string;
  userAgent: string;
  organizationId?: string;
  subOrganizationId?: string;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
};

export type TProviderSessionUser = {
  id: string;
  isAccepted?: boolean | null;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
};

export type TIssueProviderSessionInput = {
  user: TProviderSessionUser;
  authMethod: AuthMethod;
  isEmailVerified: boolean;
  aliasId?: string;
  ip: string;
  userAgent: string;
  organizationId?: string;
  callbackPort?: number;
  idpMfa?: TIdpMfaSignal;
};

export type TProviderSession = TProviderAuthCallback & { audits: TSignInAudit[] };

export type TSelectOrganizationInput = {
  userAgent: string | undefined;
  ipAddress: string;
  organizationId: string;
  userId: string;
  userAuthMethod: AuthMethod;
  actorRootOrgId?: string;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
};

export type TSelectOrganizationResult =
  | { isMfaEnabled: true; mfa: string; mfaMethod: MfaMethod; audits: TSignInAudit[] }
  | (TUserTokens & { isMfaEnabled: false; user: TUsers; audits: TSignInAudit[] });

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

export type TSignInService = {
  // Legacy SRP step one: the server's public key for the client's.
  loginGenServerPublicKey(input: {
    email: string;
    clientPublicKey: string;
    providerAuthToken?: string;
  }): Promise<{ salt: string | null | undefined; serverPublicKey: string }>;
  login(input: {
    email: string;
    password: string;
    ip: string;
    userAgent: string;
    captchaToken?: string;
  }): Promise<{ tokens: { accessToken: string; refreshToken: string }; user: TUsers }>;
  selectOrganization(input: TSelectOrganizationInput): Promise<TSelectOrganizationResult>;
  // The holder of a sign-in MFA token, for the MFA step's routes.
  authenticateMfaToken(token: string): Promise<TMfaChallengeHolder>;
  resendMfaToken(userId: string, allowedMfaMethods: MfaMethod[]): Promise<void>;
  verifyMfaToken(input: TVerifyMfaTokenInput): Promise<{ token: TUserTokens; user: TUsers }>;
  // A session for a user who proved who they are. Device tracking is left to the caller: it runs only once MFA is
  // done too.
  issueUserTokens(input: TIssueUserTokensInput): Promise<TUserTokens>;
  // What an identity provider sign-in ends in: a session, or the signup token that finishes the account first.
  issueProviderSession(input: TIssueProviderSessionInput): Promise<TProviderSession>;
};

const userPrincipal = (user: User, authMethod: AuthMethod, sessionRootOrgId?: string): TUserPrincipal => ({
  type: ActorType.USER,
  id: user.id,
  username: user.username,
  email: user.email,
  authMethod,
  isSuperAdmin: false,
  sessionRootOrgId
});

const userAuditActor = (user: User, authMethod: AuthMethod): TAuditLogActorRecord => ({
  type: ActorType.USER,
  metadata: { email: user.email, userId: user.id, username: user.username, authMethod }
});

const membershipInactive = () => new PermissionDeniedError({ message: "User organization membership is inactive" });

export class SignInService implements TSignInService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly sessionService: TSessionService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly captchaService: TCaptchaService,
    private readonly mfaFactorService: TMfaFactorService,
    private readonly mfaLockoutService: TMfaLockoutService,
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: TOrganizationsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly ssoSessionService: TSsoSessionService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly inAppNotificationService: TInAppNotificationService,
    private readonly googleSsoLogins: () => TGoogleSsoLogins,
    private readonly mailer: TDomainMailer,
    private readonly config: TSignInConfig
  ) {}

  async loginGenServerPublicKey({
    email,
    providerAuthToken,
    clientPublicKey
  }: {
    email: string;
    clientPublicKey: string;
    providerAuthToken?: string;
  }) {
    // Usernames differing only in case are separate accounts, so an exact match wins when there are several.
    const keys = await this.userStore.listPasswordHandshakeKeys(email);
    const userEnc = keys.length > 1 ? keys.find((candidate) => candidate.username === email) : keys[0];

    const loginPolicy = await this.instanceConfigService.getLoginPolicy();

    // A plain Error, so the response stays the generic 500 it has always been.
    if (!userEnc || !userEnc.isAccepted) throw new Error("Failed to find user");
    if (!userEnc.salt || !userEnc.verifier) throw new RuleViolationError({ message: "Salt or verifier not found" });

    if (!loginPolicy.allows(LoginMethod.EMAIL) && !providerAuthToken && !(await this.isOrgAdmin(userEnc.userId))) {
      throw new RuleViolationError({ message: "Login with email is disabled by administrator." });
    }

    if (!userEnc.authMethods.includes(AuthMethod.EMAIL) && !providerAuthToken) {
      throw new AuthenticationRefusedError({ message: "You are not allowed to access this resource" });
    }

    const serverSrpKey = await generateSrpServerKey(userEnc.salt, userEnc.verifier);
    const saved = await this.userStore.saveSrpHandshake({
      userId: userEnc.userId,
      clientPublicKey,
      serverPrivateKey: serverSrpKey.privateKey
    });
    if (!saved) throw new Error("Failed  to update encryption key");
    return { salt: saved.salt, serverPublicKey: serverSrpKey.pubKey };
  }

  async login({
    email: unsanitizedEmail,
    password,
    ip,
    userAgent,
    captchaToken
  }: {
    email: string;
    password: string;
    ip: string;
    userAgent: string;
    captchaToken?: string;
  }) {
    const startTime = performance.now();
    const email = sanitizeEmail(unsanitizedEmail);
    const invalidCredentials = () => new RuleViolationError({ message: "Invalid credentials" });

    try {
      const user = await this.userStore.findByUsername(email);
      if (!user) {
        logger.error(`Failed to find user for email ${email}`);
        throw invalidCredentials();
      }
      if (!user.usesEmailAuth || !user.hasPassword || !user.isEmailVerified) {
        logger.error(`User doesn't have email auth enabled ${email}`);
        throw invalidCredentials();
      }

      const loginPolicy = await this.instanceConfigService.getLoginPolicy();
      if (!loginPolicy.allows(LoginMethod.EMAIL) && !(await this.isOrgAdmin(user.id))) throw invalidCredentials();

      await this.captchaService.verifyLoginCaptcha(user.consecutiveFailedPasswordAttempts, captchaToken);

      if (!(await user.matchesPassword(password))) {
        await this.userStore.incrementFailedPasswordAttempts(user.id);
        throw invalidCredentials();
      }

      await this.userStore.resetFailedPasswordAttempts(user.id);
      const token = await this.issueUserTokens({ userId: user.id, ip, userAgent, authMethod: AuthMethod.EMAIL });

      if (this.config.isTelemetryEnabled) {
        authAttemptCounter.add(1, {
          "infisical.user.email": email,
          "infisical.user.id": user.id,
          "infisical.auth.method": AuthAttemptAuthMethod.EMAIL,
          "infisical.auth.result": AuthAttemptAuthResult.SUCCESS,
          "client.address": ip,
          "user_agent.original": userAgent
        });
      }
      recordAuthAttemptMetric({
        startTime,
        method: AuthAttemptAuthMethod.EMAIL,
        result: AuthAttemptAuthResult.SUCCESS
      });

      return { tokens: { accessToken: token.access, refreshToken: token.refresh }, user: user.toJSON() };
    } catch (error) {
      if (this.config.isTelemetryEnabled) {
        authAttemptCounter.add(1, {
          "infisical.user.email": email,
          "infisical.auth.method": AuthAttemptAuthMethod.EMAIL,
          "infisical.auth.result": AuthAttemptAuthResult.FAILURE,
          "client.address": ip,
          "user_agent.original": userAgent
        });
      }
      recordAuthAttemptMetric({
        startTime,
        method: AuthAttemptAuthMethod.EMAIL,
        result: AuthAttemptAuthResult.FAILURE,
        error
      });
      throw error;
    }
  }

  async selectOrganization({
    userAgent,
    ipAddress,
    organizationId,
    userId,
    userAuthMethod,
    actorRootOrgId,
    issuingRootOrgId,
    isMfaVerified,
    mfaMethod,
    idpMfaOrgId
  }: TSelectOrganizationInput): Promise<TSelectOrganizationResult> {
    if (!userAgent) {
      throw new AuthenticationRefusedError({
        name: "User-Agent header is required",
        message: "You are not allowed to access this resource"
      });
    }

    let user = await this.userStore.findById(userId);
    if (!user || !user.isAccepted)
      throw new RuleViolationError({ message: "User not found", name: "Find user from token" });

    // Any status: the invitation is accepted once the sign-in into the org succeeds.
    const orgMembership = await this.membershipService.findEffectiveOrgMembership({
      actor: Actor.user(user.id),
      orgId: organizationId,
      anyStatus: true
    });
    if (!orgMembership) {
      throw new PermissionDeniedError({
        message: `User does not have access to the organization with ID ${organizationId}`
      });
    }

    const principal = userPrincipal(user, userAuthMethod, issuingRootOrgId);
    const { org: selectedOrg } = await this.actorContextService.forPrincipal({ principal, orgId: organizationId });
    const isSubOrganization = selectedOrg.rootOrgId !== selectedOrg.id;

    if (!orgMembership.isActive) throw membershipInactive();

    let rootOrgActor: TActorContextBase = { principal, org: selectedOrg };
    if (isSubOrganization) {
      rootOrgActor = await this.actorContextService
        .forPrincipal({ principal, orgId: selectedOrg.rootOrgId })
        .catch((error: unknown) => {
          if (error instanceof EntityNotFoundError)
            throw new RuleViolationError({ message: "Invalid sub-organization" });
          throw error;
        });
      const rootOrgMembership = await this.membershipService.getMember(
        { scope: AccessScope.Organization, orgId: selectedOrg.rootOrgId },
        Actor.user(user.id)
      );
      if (!rootOrgMembership) {
        throw new PermissionDeniedError({ message: "User does not have access to the root organization" });
      }
      if (!rootOrgMembership.isActive) throw membershipInactive();
    }
    const rootOrg = rootOrgActor.org;

    const ssoRefusal = await this.ssoSessionService.findSsoSessionRefusal(rootOrgActor);
    if (ssoRefusal) {
      const isForeignSession = ssoRefusal.name === FOREIGN_SSO_SESSION_ERROR_NAME;
      throw new AuditedSignInRefusal(
        { message: ssoRefusal.message, ...(isForeignSession ? { name: FOREIGN_SSO_SESSION_ERROR_NAME } : {}) },
        isForeignSession
          ? [
              {
                orgId: organizationId,
                principal,
                actor: userAuditActor(user, userAuthMethod),
                event: {
                  type: EventType.SELECT_ORGANIZATION_REFUSED,
                  metadata: { organizationId, organizationName: selectedOrg.name }
                },
                ipAddress,
                userAgent
              }
            ]
          : []
      );
    }

    if (rootOrg.ssoPolicy.googleSsoAuthEnforced && userAuthMethod !== AuthMethod.GOOGLE) {
      const canBypassSso =
        rootOrg.ssoPolicy.bypassOrgAuthEnabled &&
        (await this.orgPermissionService.canBypassSso({ userId: user.id, rootOrgId: rootOrg.id }));
      if (!canBypassSso) {
        throw new PermissionDeniedError({
          message: "Google SSO is enforced for this organization. Please use Google SSO to login."
        });
      }
    }

    if (userAuthMethod === AuthMethod.GOOGLE) await this.googleSsoLogins().recordGoogleSsoLogin(rootOrg.id);

    if (!isSubOrganization) {
      await this.membershipService.acceptUserInvitation({
        userId: user.id,
        orgId: organizationId,
        onlyIfInvited: false
      });
    }

    const mfaPolicy = MfaPolicy.forOrg(await this.organizationsService.findRootMfaSettings(rootOrg.id));
    const userRecord = user.toJSON();
    const isMfaRequiredForOrg = mfaPolicy.isRequiredFor(userRecord);
    const allowedMfaMethods = mfaPolicy.allowedMethodsFor(userRecord);
    // The MFA policy belongs to the root org, so moving between a root org and its sub-orgs is not a change.
    const hasOrganizationChanged = actorRootOrgId ? actorRootOrgId !== rootOrg.id : false;
    // A session that proved a method this org no longer allows has to prove an allowed one.
    const hasMfaMethodChanged = !mfaMethod || !allowedMfaMethods.includes(mfaMethod);
    // Checked on every selection so turning the trust off applies at the next switch. While the org enforces MFA it
    // waives the whole challenge, personal flag included: passing an enforced challenge turns personal MFA on, so the
    // two cannot be told apart.
    const isMfaSatisfiedByIdp = mfaPolicy.trustsIdp({ authMethod: userAuthMethod, idpMfaOrgId });
    const shouldTriggerMfa =
      isMfaRequiredForOrg && !isMfaSatisfiedByIdp && (!isMfaVerified || hasMfaMethodChanged || hasOrganizationChanged);

    if (shouldTriggerMfa) {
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
        authMethod: userAuthMethod,
        initialMfaMethod: requiredMfaMethod,
        allowedMfaMethods,
        organizationId: rootOrg.id,
        issuingRootOrgId,
        idpMfaOrgId
      });
      return { isMfaEnabled: true, mfa, mfaMethod: requiredMfaMethod, audits: [] };
    }

    user = await this.trackDevice(user, ipAddress, userAgent);

    const tokens = await this.issueUserTokens({
      authMethod: userAuthMethod,
      userId: user.id,
      userAgent,
      ip: ipAddress,
      organizationId: isSubOrganization ? rootOrg.id : organizationId,
      subOrganizationId: isSubOrganization ? organizationId : undefined,
      issuingRootOrgId,
      isMfaVerified,
      mfaMethod,
      idpMfaOrgId
    });

    let mfaSatisfiedBy: "infisical" | "not-required" | "idp" = "infisical";
    if (!isMfaRequiredForOrg) mfaSatisfiedBy = "not-required";
    else if (isMfaSatisfiedByIdp) mfaSatisfiedBy = "idp";

    const audits: TSignInAudit[] = [];
    // Break glass: not this org's own SAML, OIDC or LDAP session, nor Google, while one of them is enforced.
    const isAuthEnforcedBypass =
      rootOrg.ssoPolicy.authEnforced &&
      rootOrg.ssoPolicy.bypassOrgAuthEnabled &&
      !SsoSessionIssuer.isIssuedByOrg({ authMethod: userAuthMethod, issuingRootOrgId, rootOrgId: rootOrg.id }) &&
      userAuthMethod !== AuthMethod.GOOGLE;
    const isGoogleSsoEnforcedBypass =
      rootOrg.ssoPolicy.googleSsoAuthEnforced &&
      rootOrg.ssoPolicy.bypassOrgAuthEnabled &&
      userAuthMethod !== AuthMethod.GOOGLE;
    if (isAuthEnforcedBypass || isGoogleSsoEnforcedBypass) {
      audits.push({
        orgId: organizationId,
        principal,
        actor: { type: ActorType.USER, metadata: { email: user.email, userId: user.id, username: user.username } },
        event: { type: EventType.ORG_ADMIN_BYPASS_SSO, metadata: {} },
        ipAddress,
        userAgent
      });
      await this.alertAdminsOfSsoBypass({ user, organizationId, ipAddress, userAgent });
    }

    audits.push({
      orgId: organizationId,
      principal,
      actor: userAuditActor(user, userAuthMethod),
      event: isSubOrganization
        ? {
            type: EventType.SELECT_SUB_ORGANIZATION,
            metadata: {
              organizationId,
              organizationName: selectedOrg.name,
              rootOrganizationId: selectedOrg.rootOrgId,
              mfaSatisfiedBy
            }
          }
        : {
            type: EventType.SELECT_ORGANIZATION,
            metadata: { organizationId, organizationName: selectedOrg.name, mfaSatisfiedBy }
          },
      ipAddress,
      userAgent
    });

    return { ...tokens, user: user.toJSON(), isMfaEnabled: false, audits };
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
    const user = await this.userStore.findById(userId);
    if (!user) throw new Error("Failed to authenticate user");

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
    if (!verifiedUser) throw new Error("Failed to authenticate user");

    await this.mfaLockoutService.resetMfaLockStatus(userId);

    const token = await this.issueUserTokens({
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

  async issueUserTokens({
    userId,
    ip,
    userAgent,
    organizationId,
    subOrganizationId,
    authMethod,
    issuingRootOrgId,
    isMfaVerified,
    mfaMethod,
    idpMfaOrgId
  }: TIssueUserTokensInput): Promise<TUserTokens> {
    const session = await this.sessionService.findOrCreateSession({ userAgent, ip, userId });

    // Sign-ins from the same IP and user agent reuse one session, so a password-only sign-in would otherwise inherit
    // the MFA an earlier one proved on it.
    if (!isMfaVerified) await this.mfaLockoutService.clearRecentMfaAuth(userId, session.id);

    let accessTokenLifetime: string | number = this.config.accessTokenLifetime;
    let refreshTokenLifetime: string | number = this.config.refreshTokenLifetime;
    if (organizationId) {
      await this.membershipService.recordUserLogin({ userId, orgId: organizationId, authMethod });
      const orgLifetime = await this.organizationsService.getUserTokenExpiration(organizationId);
      accessTokenLifetime = getMinExpiresIn(this.config.accessTokenLifetime, orgLifetime);
      refreshTokenLifetime = orgLifetime;
    }

    const claims = {
      authMethod,
      userId,
      tokenVersionId: session.id,
      organizationId,
      subOrganizationId,
      issuingRootOrgId,
      isMfaVerified,
      mfaMethod,
      idpMfaOrgId
    };
    const access = crypto
      .jwt()
      .sign(
        { ...claims, authTokenType: AuthTokenType.ACCESS_TOKEN, accessVersion: session.accessVersion },
        this.config.authSecret,
        { expiresIn: accessTokenLifetime }
      );
    const refresh = crypto
      .jwt()
      .sign(
        { ...claims, authTokenType: AuthTokenType.REFRESH_TOKEN, refreshVersion: session.refreshVersion },
        this.config.authSecret,
        { expiresIn: refreshTokenLifetime }
      );
    return { access, refresh, tokenVersionId: session.id };
  }

  async issueProviderSession({
    user,
    authMethod,
    isEmailVerified,
    aliasId,
    ip,
    userAgent,
    organizationId,
    callbackPort,
    idpMfa
  }: TIssueProviderSessionInput): Promise<TProviderSession> {
    // SSO configs live on root orgs, so the org an IdP sign-in names is the issuing root org. A social sign-in may name
    // an org too (the default auth org) and must not be bound to it.
    const issuingRootOrgId = SsoSessionIssuer.isSsoAuthMethod(authMethod) ? organizationId : undefined;
    const idpMfaOrgId = idpMfa?.verified ? organizationId : undefined;

    // A first sign-in that still has to verify its mailbox finishes in completeAccount, which mints the session from
    // this token, so the IdP's MFA proof rides along.
    if (!user.isAccepted || !isEmailVerified) {
      const signupToken = crypto.jwt().sign(
        {
          authTokenType: AuthTokenType.SIGNUP_TOKEN,
          userId: user.id,
          authMethod,
          isEmailVerified,
          aliasId,
          organizationId,
          issuingRootOrgId,
          idpMfaOrgId,
          callbackPort,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName
        },
        this.config.authSecret,
        { expiresIn: this.config.signupTokenLifetime }
      );
      return { result: ProviderAuthResult.SIGNUP_REQUIRED, signupToken, callbackPort, audits: [] };
    }

    const tokens = await this.issueUserTokens({
      userId: user.id,
      ip,
      userAgent,
      authMethod,
      issuingRootOrgId,
      idpMfaOrgId
    });

    const audits: TSignInAudit[] = [];
    if (organizationId) {
      await this.membershipService.acceptUserInvitation({
        userId: user.id,
        orgId: organizationId,
        onlyIfInvited: true
      });
      // The session token only carries the verdict, so the raw IdP values are recorded for admins.
      const username = user.username ?? user.email ?? "";
      audits.push({
        orgId: organizationId,
        principal: {
          type: ActorType.USER,
          id: user.id,
          username,
          email: user.email ?? null,
          authMethod,
          isSuperAdmin: false,
          sessionRootOrgId: issuingRootOrgId
        },
        actor: {
          type: ActorType.USER,
          metadata: {
            email: user.email,
            userId: user.id,
            username,
            authMethod
          }
        },
        event: {
          type: EventType.USER_LOGIN,
          metadata: { organizationId, authProvider: authMethod, ...(idpMfa && { idpMfa }) }
        },
        ipAddress: ip,
        userAgent
      });
    }

    return { result: ProviderAuthResult.SESSION, tokens, callbackPort, audits };
  }

  // Lockout prevention: an org admin keeps a sign-in method the instance turned off.
  private async isOrgAdmin(userId: string) {
    const organizations = await this.organizationsService.listUserOrganizations(userId);
    return organizations.some((organization) => organization.userRole === OrgMembershipRole.Admin);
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

  // Only once the sign-in is complete, MFA included: a new device is told about by mail and in the app.
  private async trackDevice(user: User, ip: string, userAgent: string): Promise<User> {
    if (!user.recordDevice({ ip, userAgent })) return user;
    const saved = await this.userStore.saveDevices(user);
    await this.inAppNotificationService.createUserNotifications([
      {
        userId: user.id,
        type: NotificationType.LOGIN_FROM_NEW_DEVICE,
        title: "Login From New Device",
        body: `A new device with IP **${ip}** and User Agent **${userAgent}** has logged into your account.`
      }
    ]);
    if (user.email) {
      await this.mailer
        .sendMail({
          template: SmtpTemplates.NewDeviceJoin,
          subjectLine: "Successful login from new device",
          recipients: [user.email],
          substitutions: { email: user.email, timestamp: new Date().toString(), ip, userAgent }
        })
        .catch((error) => logger.error(error, "Failed to send new device login email"));
    }
    return saved;
  }

  private async alertAdminsOfSsoBypass({
    user,
    organizationId,
    ipAddress,
    userAgent
  }: {
    user: User;
    organizationId: string;
    ipAddress: string;
    userAgent: string;
  }) {
    const members = await this.membershipService.listMembers(
      { scope: AccessScope.Organization, orgId: organizationId },
      { actorType: ActorType.USER }
    );
    const adminIds = members
      .filter((membership) => membership.roles.some((role) => role.role === OrgMembershipRole.Admin))
      .map((membership) => membership.actor.id)
      .filter((adminId) => adminId !== user.id);
    const admins = await this.userStore.listByIds([...new Set(adminIds)]);
    const adminEmails = admins.map((admin) => admin.email).filter((email): email is string => Boolean(email));
    if (!adminEmails.length) return;

    await this.inAppNotificationService.createUserNotifications(
      admins.map((admin) => ({
        userId: admin.id,
        orgId: organizationId,
        type: NotificationType.ADMIN_SSO_BYPASS,
        title: "Security Alert: SSO Bypass",
        body: `The organization member **${user.email}** has bypassed enforced SSO login.`
      }))
    );
    await this.mailer
      .sendMail({
        recipients: adminEmails,
        subjectLine: "Security Alert: SSO Bypass",
        substitutions: {
          email: user.email,
          timestamp: new Date().toISOString(),
          ip: ipAddress,
          userAgent,
          siteUrl: removeTrailingSlash(this.config.siteUrl || "https://app.infisical.com"),
          orgId: organizationId
        },
        template: SmtpTemplates.OrgAdminBreakglassAccess
      })
      .catch((error) => logger.error(error, "Failed to send SSO bypass alert email"));
  }
}
