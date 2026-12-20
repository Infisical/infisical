import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { userPrincipal } from "@app/lib/auth/principal";
import { crypto } from "@app/lib/crypto";

import type { TProviderAuthCallback } from "../../models/provider-auth";
import { ProviderAuthResult } from "../../models/provider-auth";
import { SsoSessionIssuer } from "../../models/sso-session-issuer";
import type { TIdpMfaSignal } from "../dependencies";
import { TSignInAudit, userAuditActor } from "../helpers/sign-in-audit";
import { TMfaLockoutService } from "../mfa-lockout/service";
import { TSessionService, TUserTokens } from "../sessions/service";

export type { TUserTokens };

export type TSessionIssuanceConfig = {
  // AUTH_SECRET: signs the signup token.
  authSecret: string;
  // JWT_SIGNUP_LIFETIME
  signupTokenLifetime: string;
};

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

// What every sign-in ends in once the user proved who they are: password, MFA, org selection, SSO, social, signup and
// super-admin all mint their session here.
export type TSessionIssuanceService = {
  // A session for a user who proved who they are. Device tracking is left to the caller: it runs only once MFA is
  // done too.
  issueUserTokens(input: TIssueUserTokensInput): Promise<TUserTokens>;
  // What an identity provider sign-in ends in: a session, or the signup token that finishes the account first.
  issueProviderSession(input: TIssueProviderSessionInput): Promise<TProviderSession>;
};

export class SessionIssuanceService implements TSessionIssuanceService {
  constructor(
    private readonly sessionService: TSessionService,
    private readonly mfaLockoutService: TMfaLockoutService,
    private readonly membershipService: TMembershipService,
    private readonly config: TSessionIssuanceConfig
  ) {}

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

    if (organizationId) await this.membershipService.recordUserLogin({ userId, orgId: organizationId, authMethod });

    return this.sessionService.issueSessionTokens({
      session,
      claims: {
        authMethod,
        userId,
        tokenVersionId: session.id,
        organizationId,
        subOrganizationId,
        issuingRootOrgId,
        isMfaVerified,
        mfaMethod,
        idpMfaOrgId
      }
    });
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
      const auditUser = { id: user.id, username: user.username ?? user.email ?? "", email: user.email };
      audits.push({
        orgId: organizationId,
        principal: userPrincipal(auditUser, authMethod, issuingRootOrgId),
        actor: userAuditActor(auditUser, authMethod),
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
}
