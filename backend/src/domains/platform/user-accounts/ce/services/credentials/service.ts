import { TUsers } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { sendMailOrThrow, SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { sanitizeEmail } from "@app/lib/validator";
import { BREACHED_PASSWORD_ERROR_NAME, BREACHED_PASSWORD_MESSAGE } from "@app/lib/validator/breached-password";

import { EmailDispatchPurpose } from "../../models/email-dispatch";
import { TokenType } from "../../models/one-time-token";
import { User } from "../../models/user";
import { TCaptchaService } from "../captcha/service";
import {
  TAccountRecoveryTokenCache,
  TBreachedPasswordClient,
  TEmailDispatchMetrics,
  TUserStore
} from "../dependencies";
import { TEmailDispatchService } from "../email-dispatch/service";
import { verifyRecoveryToken } from "../helpers/recovery-token";
import { TOneTimeTokenService } from "../one-time-tokens/service";
import { TSessionService } from "../sessions/service";

export type TCredentialConfig = {
  // AUTH_SECRET: signs and verifies the token a verified recovery email is exchanged for.
  authSecret: string;
  // SALT_ROUNDS for password hashes.
  saltRounds: number;
  // JWT_SIGNUP_LIFETIME: how long the recovery token lasts.
  recoveryTokenLifetime: string;
  siteUrl?: string;
  isCloud: boolean;
};

export type TCredentialService = {
  // Mails the user a code that proves they own the account before a password is set.
  sendPasswordSetupEmail(userId: string): Promise<void>;
  // Sets the password and turns email sign-in on, then signs the user out everywhere.
  setupPassword(input: { userId: string; password: string; token: string }): Promise<void>;
  // The user proved the recovery email: the bearer token that step handed out replaces the old password.
  resetPasswordWithRecoveryToken(input: { authorization: string | undefined; newPassword: string }): Promise<void>;
  // A signed-in user replaces their password, proving the current one.
  changePassword(input: { userId: string; currentPassword: string; newPassword: string }): Promise<void>;
  // Step 1 of account recovery: mails a code when the account exists. The answer never says whether it did.
  sendRecoveryEmail(input: { email: string; ip: string; captchaToken?: string }): Promise<void>;
  // Step 2: exchanges the emailed code for the token that authorizes a reset.
  verifyRecoveryEmail(input: {
    email: string;
    code: string;
  }): Promise<{ token: string; user: TUsers; userEncryptionVersion: 2 }>;
  // For an account that signs in another way: lets it also sign in with email, so a password can be set.
  enableEmailAuth(authorization: string | undefined): Promise<void>;
};

const DUMMY_USER_ID = "00000000-0000-0000-0000-000000000000";

const invalidRecoveryToken = () => new AuthenticationRefusedError({ message: "Invalid recovery token" });

const invalidVerification = () => new RuleViolationError({ message: "Invalid or expired verification request" });

const nowInSeconds = () => Math.floor(Date.now() / 1000);

export class CredentialService implements TCredentialService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly sessionService: Pick<TSessionService, "revokeAllSessions">,
    private readonly membershipService: Pick<TMembershipService, "listUserOrgMemberships">,
    private readonly emailDispatchService: TEmailDispatchService,
    private readonly captchaService: TCaptchaService,
    private readonly accountRecoveryTokenCache: TAccountRecoveryTokenCache,
    private readonly breachedPasswordClient: TBreachedPasswordClient,
    private readonly emailDispatchMetrics: TEmailDispatchMetrics,
    private readonly mailer: TDomainMailer,
    private readonly config: TCredentialConfig
  ) {}

  async sendPasswordSetupEmail(userId: string): Promise<void> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new RuleViolationError({ message: `Could not find user with ID ${userId}` });
    user.assertCanSetPassword();

    const token = await this.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_PASSWORD_SETUP, userId });

    const email = user.email ?? user.username;
    await sendMailOrThrow(
      this.mailer,
      {
        template: SmtpTemplates.SetupPassword,
        recipients: [email],
        subjectLine: "Infisical Password Setup",
        substitutions: {
          email,
          token,
          callback_url: this.config.siteUrl ? `${this.config.siteUrl}/password-setup` : ""
        }
      },
      this.config
    );
  }

  async setupPassword({ userId, password, token }: { userId: string; password: string; token: string }) {
    // Before the token is consumed, so a refused password leaves the link usable.
    await this.assertNotBreached(password);

    try {
      await this.oneTimeTokenService.consume({ type: TokenType.TOKEN_EMAIL_PASSWORD_SETUP, userId, code: token });
    } catch {
      throw new RuleViolationError({ message: "Expired or invalid token. Please try again." });
    }

    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw new RuleViolationError({ message: `Could not find user with ID ${userId}` });

    user.setupPassword(await crypto.hashing().createHash(password, this.config.saltRounds));
    await this.userStore.savePasswordSetup(user);

    await this.sessionService.revokeAllSessions(userId);
  }

  async resetPasswordWithRecoveryToken({
    authorization,
    newPassword
  }: {
    authorization: string | undefined;
    newPassword: string;
  }) {
    const { userId, jti, exp } = verifyRecoveryToken(authorization, this.config.authSecret);
    if (!jti || !exp) throw invalidRecoveryToken();

    // Before the claim, so the same link can be retried.
    await this.assertNotBreached(newPassword);
    // The lookup can outlast the token.
    if (exp <= nowInSeconds()) throw invalidRecoveryToken();

    // The marker lives as long as the token itself, so a longer JWT_SIGNUP_LIFETIME can't outlast it and reopen the
    // reuse window.
    const claimed = await this.accountRecoveryTokenCache.claim({
      userId,
      tokenId: jti,
      ttlInSeconds: Math.max(1, exp - nowInSeconds())
    });
    if (!claimed) throw invalidRecoveryToken();

    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw new RuleViolationError({ message: "Invalid token" });
    user.assertCanResetPassword();

    await this.replacePassword(user, newPassword);
  }

  async changePassword({
    userId,
    currentPassword,
    newPassword
  }: {
    userId: string;
    currentPassword: string;
    newPassword: string;
  }) {
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw new RuleViolationError({ message: "Invalid token" });
    user.assertCanResetPassword();
    await user.assertCanChangePassword(currentPassword);
    await this.assertNotBreached(newPassword);

    await this.replacePassword(user, newPassword);
  }

  async sendRecoveryEmail({
    email: unsanitizedUsername,
    ip,
    captchaToken
  }: {
    email: string;
    ip: string;
    captchaToken?: string;
  }) {
    const purpose = EmailDispatchPurpose.AccountRecovery;

    try {
      await this.captchaService.verifyPublicEmailCaptcha(captchaToken);
    } catch (error) {
      this.emailDispatchMetrics.recordRequest({ purpose, email: unsanitizedUsername, outcome: "captcha-rejected" });
      throw error;
    }

    const { mailboxHash } = await this.emailDispatchService.checkMailboxCooldown({
      purpose,
      email: unsanitizedUsername
    });

    await this.emailDispatchService.startMailboxCooldown({ purpose, mailboxHash });

    const { isNewSource, isNewMailbox } = await this.emailDispatchService.probeTraffic({ purpose, mailboxHash, ip });
    if (isNewSource) this.emailDispatchMetrics.recordDistinct({ purpose, dimension: "source" });
    if (isNewMailbox) this.emailDispatchMetrics.recordDistinct({ purpose, dimension: "mailbox" });

    // Not awaited, so a response doesn't reveal through its timing whether the account exists.
    void this.mailRecoveryCode({ unsanitizedUsername, mailboxHash }).catch((err) =>
      logger.error(err, "Failed to send account recovery email")
    );
  }

  async verifyRecoveryEmail({ email: unsanitizedUsername, code }: { email: string; code: string }) {
    const username = sanitizeEmail(unsanitizedUsername);
    const user = await this.userStore.findByUsername(username);

    // A dummy id stands in when there is no account, so the work done is the same.
    const shouldReject = !user || !user.isAccepted;

    try {
      await this.oneTimeTokenService.consume({
        type: TokenType.TOKEN_EMAIL_PASSWORD_RESET,
        userId: shouldReject ? DUMMY_USER_ID : user.id,
        code
      });
    } catch {
      throw invalidVerification();
    }

    if (shouldReject) throw invalidVerification();

    await this.emailDispatchService.clearMailboxThrottle({
      purpose: EmailDispatchPurpose.AccountRecovery,
      mailboxHash: this.emailDispatchService.hashAddress(username).mailboxHash
    });

    const token = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.ACCOUNT_RECOVERY_TOKEN,
        userId: user.id,
        jti: crypto.randomBytes(16).toString("hex")
      },
      this.config.authSecret,
      { expiresIn: this.config.recoveryTokenLifetime }
    );

    return { token, user: user.toJSON(), userEncryptionVersion: 2 as const };
  }

  async enableEmailAuth(authorization: string | undefined) {
    const { userId } = verifyRecoveryToken(authorization, this.config.authSecret);
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw new RuleViolationError({ message: "Failed to find user" });

    if (user.usesEmailAuth) return;
    user.enableEmailAuth();
    await this.userStore.saveAuthMethods(user);
  }

  private async mailRecoveryCode({
    unsanitizedUsername,
    mailboxHash
  }: {
    unsanitizedUsername: string;
    mailboxHash: string;
  }) {
    const purpose = EmailDispatchPurpose.AccountRecovery;
    const user = await this.userStore.findByUsername(sanitizeEmail(unsanitizedUsername));
    if (!user) {
      this.emailDispatchMetrics.recordRequest({ purpose, email: unsanitizedUsername, outcome: "no-recipient" });
      throw new RuleViolationError({ message: "Failed to find user data" });
    }
    if (!user.isAccepted) return;

    if (!(await this.emailDispatchService.consumeMailboxAllowance({ purpose, mailboxHash }))) {
      this.emailDispatchMetrics.recordRequest({ purpose, email: unsanitizedUsername, outcome: "mailbox-capped" });
      logger.info(`Account recovery email suppressed by the per-mailbox cap [mailboxHash=${mailboxHash}]`);
      return;
    }

    const { siteUrl, isCloud } = this.config;
    const substitutions: Record<string, unknown> = {
      username: user.username,
      isCloud,
      siteUrl: siteUrl || "",
      hasEmailAuth: user.usesEmailAuth,
      callback_url: siteUrl ? `${siteUrl}/account-recovery-reset` : ""
    };

    if (!user.usesEmailAuth) {
      const memberships = await this.membershipService.listUserOrgMemberships(user.id);
      substitutions.lastLoginMethod =
        memberships
          .filter((membership) => membership.lastLoginAuthMethod)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]?.lastLoginAuthMethod || null;
    }

    substitutions.token = await this.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_PASSWORD_RESET,
      userId: user.id
    });

    await this.mailer.sendMail({
      template: SmtpTemplates.ResetPassword,
      recipients: [user.email ?? user.username],
      subjectLine: "Infisical account recovery",
      substitutions
    });

    this.emailDispatchMetrics.recordRequest({ purpose, email: unsanitizedUsername, outcome: "sent" });
  }

  private async replacePassword(user: User, newPassword: string) {
    user.replacePassword(await crypto.hashing().createHash(newPassword, this.config.saltRounds));
    await this.userStore.savePassword(user);
    await this.sessionService.revokeAllSessions(user.id);
  }

  private async assertNotBreached(password: string) {
    if (await this.breachedPasswordClient.isBreached(password)) {
      throw new RuleViolationError({ name: BREACHED_PASSWORD_ERROR_NAME, message: BREACHED_PASSWORD_MESSAGE });
    }
  }
}
