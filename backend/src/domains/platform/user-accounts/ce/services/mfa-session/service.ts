import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { KeyStoreTtls } from "@app/keystore/keystore";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { isCliUserAgent } from "@app/lib/cli-version/cli-version-fns";

import { MfaPolicy, TStepUpChallenge } from "../../models/mfa-policy";
import { MfaSession, MfaSessionStatus, MfaStepUpResource, TMfaStepUpResource } from "../../models/mfa-session";
import { TokenType } from "../../models/one-time-token";
import { TMfaChallengeCache, TMfaSessionCache, TUserStore } from "../dependencies";
import { TMfaFactorService } from "../mfa-factors/service";
import { TMfaLockoutService } from "../mfa-lockout/service";
import { TOneTimeTokenService } from "../one-time-tokens/service";
import { TSessionService } from "../sessions/service";

export type TMfaSessionService = {
  // The challenge the user faces for a sensitive action in the session's org. With `excludeMethod` (removing that
  // factor) a substitute is challenged instead, since the removed one is usually lost.
  getStepUpMethod(input: {
    userId: string;
    orgId: string | undefined;
    excludeMethod?: MfaMethod;
  }): Promise<TStepUpChallenge>;
  // Enrolling a factor is protected by the user's strongest existing factor. Null when they have none.
  getFactorEnrollmentStepUpMethods(userId: string): Promise<TStepUpChallenge | null>;
  createMfaSession(input: {
    userId: string;
    resourceId: string;
    mfaMethod: MfaMethod;
    initiatingTokenVersionId?: string;
    allowCliHandoff?: boolean;
  }): Promise<string>;
  // A session that is already verified, for a factor the caller has just proven by other means (enrolling it). It
  // carries the same binding as one verified through a challenge: user, resource, method and login session.
  issueVerifiedMfaSession(input: {
    userId: string;
    resourceId: TMfaStepUpResource;
    mfaMethod: MfaMethod;
    initiatingTokenVersionId: string;
  }): Promise<string>;
  getMfaSession(mfaSessionId: string): Promise<MfaSession | null>;
  deleteMfaSession(mfaSessionId: string): Promise<void>;
  // Throttled per user, so re-hitting a step-up gated endpoint cannot flood the inbox.
  sendStepUpMfaCode(userId: string, email: string): Promise<void>;
  verifyMfaSession(input: {
    mfaSessionId: string;
    userId: string;
    tokenVersionId: string;
    mfaToken: string;
    mfaMethod: MfaMethod;
  }): Promise<{ success: boolean; message: string }>;
  getMfaSessionStatus(input: {
    mfaSessionId: string;
    userId: string;
    tokenVersionId: string;
  }): Promise<{ status: MfaSessionStatus; mfaMethod: MfaMethod }>;
  // The step-up guard: see MfaSession.authorizes.
  isMfaSessionActive(input: {
    mfaSessionId: string;
    userId: string;
    resourceId: string;
    tokenVersionId: string;
    acceptedMfaMethods?: MfaMethod[];
  }): Promise<boolean>;
  // Rejects a locked-out user before a new session (and the client popup) is minted.
  enforceStepUpMfaLockout(userId: string): Promise<void>;
  hasRecentMfaAuth(userId: string, tokenVersionId: string, acceptedMfaMethods: MfaMethod[]): Promise<boolean>;
};

export class MfaSessionService implements TMfaSessionService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly mfaSessionCache: TMfaSessionCache,
    private readonly mfaChallengeCache: TMfaChallengeCache,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly sessionService: TSessionService,
    private readonly mailer: TDomainMailer,
    private readonly mfaFactorService: TMfaFactorService,
    private readonly mfaLockoutService: TMfaLockoutService,
    private readonly organizationsService: TOrganizationsService
  ) {}

  async getStepUpMethod({
    userId,
    orgId,
    excludeMethod
  }: {
    userId: string;
    orgId: string | undefined;
    excludeMethod?: MfaMethod;
  }): Promise<TStepUpChallenge> {
    const [user, orgSettings] = await Promise.all([
      this.userStore.findById(userId),
      orgId ? this.organizationsService.findRootMfaSettings(orgId) : null
    ]);
    const policy = MfaPolicy.forOrg(orgSettings);
    const enrolledMethods = user ? await this.mfaFactorService.getEnrolledMethods(user) : [];
    const enforcingPolicies =
      user && excludeMethod
        ? (await this.mfaFactorService.findEnforcingOrgs(userId)).map((org) => MfaPolicy.forOrg(org))
        : [];

    return policy.stepUpChallenge({
      user: user ? user.toJSON() : null,
      enrolledMethods,
      enforcingPolicies,
      excludeMethod
    });
  }

  async getFactorEnrollmentStepUpMethods(userId: string): Promise<TStepUpChallenge | null> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new EntityNotFoundError({ message: "User not found" });

    const [strongestFactor] = await this.mfaFactorService.getEnrolledMethods(user);
    return strongestFactor ? { challenge: strongestFactor, accepted: [strongestFactor] } : null;
  }

  async createMfaSession({
    userId,
    resourceId,
    mfaMethod,
    initiatingTokenVersionId,
    allowCliHandoff
  }: {
    userId: string;
    resourceId: string;
    mfaMethod: MfaMethod;
    initiatingTokenVersionId?: string;
    allowCliHandoff?: boolean;
  }): Promise<string> {
    const session = MfaSession.create({ userId, resourceId, mfaMethod, initiatingTokenVersionId, allowCliHandoff });
    await this.mfaSessionCache.put(session, KeyStoreTtls.MfaSessionInSeconds);
    return session.id;
  }

  async issueVerifiedMfaSession({
    userId,
    resourceId,
    mfaMethod,
    initiatingTokenVersionId
  }: {
    userId: string;
    resourceId: TMfaStepUpResource;
    mfaMethod: MfaMethod;
    initiatingTokenVersionId: string;
  }): Promise<string> {
    const session = MfaSession.create({ userId, resourceId, mfaMethod, initiatingTokenVersionId }).activate();
    await this.mfaSessionCache.put(session, KeyStoreTtls.MfaSessionInSeconds);
    return session.id;
  }

  getMfaSession(mfaSessionId: string): Promise<MfaSession | null> {
    return this.mfaSessionCache.find(mfaSessionId);
  }

  deleteMfaSession(mfaSessionId: string): Promise<void> {
    return this.mfaSessionCache.delete(mfaSessionId);
  }

  async sendStepUpMfaCode(userId: string, email: string): Promise<void> {
    if (!(await this.mfaChallengeCache.claimEmailCodeSlot(userId))) return;

    const code = await this.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId });
    await this.mailer.sendMail({
      template: SmtpTemplates.EmailMfa,
      subjectLine: "Infisical MFA code",
      recipients: [email],
      substitutions: { code }
    });
  }

  private async canCompleteFromSession(mfaSession: MfaSession, userId: string, tokenVersionId: string) {
    const completion = mfaSession.completionFrom(tokenVersionId);
    if (completion !== "needs-cli-handoff") return completion === "same-session";

    const initiatingSession = await this.sessionService.findSession({
      id: mfaSession.initiatingTokenVersionId as string,
      userId
    });
    return isCliUserAgent(initiatingSession?.userAgent ?? undefined);
  }

  async verifyMfaSession({
    mfaSessionId,
    userId,
    tokenVersionId,
    mfaToken,
    mfaMethod
  }: {
    mfaSessionId: string;
    userId: string;
    tokenVersionId: string;
    mfaToken: string;
    mfaMethod: MfaMethod;
  }): Promise<{ success: boolean; message: string }> {
    const mfaSession = await this.mfaSessionCache.find(mfaSessionId);
    if (!mfaSession) throw new RuleViolationError({ message: "MFA session not found or expired" });
    if (mfaSession.mfaMethod !== mfaMethod) {
      throw new RuleViolationError({ message: "MFA method does not match the session" });
    }
    if (mfaSession.userId !== userId) {
      throw new PermissionDeniedError({ message: "MFA session does not belong to current user" });
    }
    if (!(await this.canCompleteFromSession(mfaSession, userId, tokenVersionId))) {
      throw new PermissionDeniedError({ message: "MFA session does not belong to current session" });
    }

    await this.mfaLockoutService.enforceStepUpMfaLockStatus(userId);
    await this.mfaLockoutService.reserveStepUpMfaAttempt(userId);

    try {
      if (mfaMethod === MfaMethod.EMAIL) {
        await this.oneTimeTokenService.consume({ type: TokenType.TOKEN_EMAIL_MFA, userId, code: mfaToken });
      } else if (mfaMethod === MfaMethod.TOTP) {
        if (mfaToken.length !== 6) throw new RuleViolationError({ message: "Please use a valid TOTP code." });
        await this.mfaFactorService.verifyTotp({ userId, totp: mfaToken });
      } else if (mfaMethod === MfaMethod.WEBAUTHN) {
        await this.oneTimeTokenService.consume({ type: TokenType.TOKEN_WEBAUTHN_SESSION, userId, code: mfaToken });
      }
    } catch {
      throw new RuleViolationError({ message: "Invalid MFA code" });
    }

    await this.mfaLockoutService.resetStepUpMfaLockStatus(userId);
    if (mfaMethod === MfaMethod.EMAIL) await this.mfaChallengeCache.releaseEmailCodeSlot(userId);

    await this.mfaSessionCache.put(mfaSession.activate(), KeyStoreTtls.MfaSessionInSeconds);

    if (mfaSession.resourceId === MfaStepUpResource.MfaManagement) {
      await this.mfaLockoutService.recordRecentMfaAuth(userId, tokenVersionId, mfaMethod);
    }

    return { success: true, message: "MFA verification successful" };
  }

  async getMfaSessionStatus({
    mfaSessionId,
    userId,
    tokenVersionId
  }: {
    mfaSessionId: string;
    userId: string;
    tokenVersionId: string;
  }): Promise<{ status: MfaSessionStatus; mfaMethod: MfaMethod }> {
    const mfaSession = await this.mfaSessionCache.find(mfaSessionId);
    if (!mfaSession) throw new EntityNotFoundError({ message: "MFA session not found or expired" });
    if (mfaSession.userId !== userId) {
      throw new PermissionDeniedError({ message: "MFA session does not belong to current user" });
    }
    if (!(await this.canCompleteFromSession(mfaSession, userId, tokenVersionId))) {
      throw new PermissionDeniedError({ message: "MFA session does not belong to current session" });
    }
    return { status: mfaSession.status, mfaMethod: mfaSession.mfaMethod };
  }

  async isMfaSessionActive({
    mfaSessionId,
    userId,
    resourceId,
    tokenVersionId,
    acceptedMfaMethods
  }: {
    mfaSessionId: string;
    userId: string;
    resourceId: string;
    tokenVersionId: string;
    acceptedMfaMethods?: MfaMethod[];
  }): Promise<boolean> {
    const mfaSession = await this.mfaSessionCache.find(mfaSessionId);
    return Boolean(mfaSession?.authorizes({ userId, resourceId, tokenVersionId, acceptedMfaMethods }));
  }

  enforceStepUpMfaLockout(userId: string): Promise<void> {
    return this.mfaLockoutService.enforceStepUpMfaLockStatus(userId);
  }

  hasRecentMfaAuth(userId: string, tokenVersionId: string, acceptedMfaMethods: MfaMethod[]): Promise<boolean> {
    return this.mfaLockoutService.hasRecentMfaAuth(userId, tokenVersionId, acceptedMfaMethods);
  }
}
