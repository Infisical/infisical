import { TUsers } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { generateSrpServerKey } from "@app/lib/crypto";
import { logger } from "@app/lib/logger";
import { AuthAttemptAuthMethod, AuthAttemptAuthResult, recordUserSignInAttempt } from "@app/lib/telemetry/metrics";

import { EmailAddress } from "../../models/email-address";
import { TCaptchaService } from "../captcha/service";
import { TUserStore } from "../dependencies";
import { TSessionIssuanceService } from "../session-issuance/service";

export type TPasswordSignInConfig = {
  // OTEL_TELEMETRY_COLLECTION_ENABLED: the per-user sign-in attempt counter.
  isTelemetryEnabled: boolean;
};

export type TPasswordSignInService = {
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
};

export class PasswordSignInService implements TPasswordSignInService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly captchaService: TCaptchaService,
    private readonly sessionIssuanceService: TSessionIssuanceService,
    private readonly organizationsService: TOrganizationsService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly config: TPasswordSignInConfig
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

    // One answer for every account that can't take a password, so the refusal doesn't tell which ones exist.
    const invalidCredentials = new RuleViolationError({ message: "Invalid credentials" });
    if (!userEnc || !userEnc.isAccepted || !userEnc.salt || !userEnc.verifier) throw invalidCredentials;

    // Lockout prevention: an org admin keeps a sign-in method the instance turned off.
    if (
      !loginPolicy.allows(LoginMethod.EMAIL) &&
      !providerAuthToken &&
      !(await this.organizationsService.isAdminOfAnyOrg(userEnc.userId))
    ) {
      throw new RuleViolationError({ message: "Login with email is disabled by administrator." });
    }

    if (!userEnc.authMethods.includes(AuthMethod.EMAIL) && !providerAuthToken) throw invalidCredentials;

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
    const email = EmailAddress.normalize(unsanitizedEmail);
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
      if (!loginPolicy.allows(LoginMethod.EMAIL) && !(await this.organizationsService.isAdminOfAnyOrg(user.id)))
        throw invalidCredentials();

      await this.captchaService.verifyLoginCaptcha(user.consecutiveFailedPasswordAttempts, captchaToken);

      if (!(await user.matchesPassword(password))) {
        await this.userStore.incrementFailedPasswordAttempts(user.id);
        throw invalidCredentials();
      }

      await this.userStore.resetFailedPasswordAttempts(user.id);
      const token = await this.sessionIssuanceService.issueUserTokens({
        userId: user.id,
        ip,
        userAgent,
        authMethod: AuthMethod.EMAIL
      });

      recordUserSignInAttempt({
        countAttempt: this.config.isTelemetryEnabled,
        startTime,
        method: AuthAttemptAuthMethod.EMAIL,
        result: AuthAttemptAuthResult.SUCCESS,
        attributes: {
          "infisical.user.email": email,
          "infisical.user.id": user.id,
          "client.address": ip,
          "user_agent.original": userAgent
        }
      });

      return { tokens: { accessToken: token.access, refreshToken: token.refresh }, user: user.toJSON() };
    } catch (error) {
      recordUserSignInAttempt({
        countAttempt: this.config.isTelemetryEnabled,
        startTime,
        method: AuthAttemptAuthMethod.EMAIL,
        result: AuthAttemptAuthResult.FAILURE,
        error,
        attributes: {
          "infisical.user.email": email,
          "client.address": ip,
          "user_agent.original": userAgent
        }
      });
      throw error;
    }
  }
}
