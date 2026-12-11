import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KeyStoreTtls } from "@app/keystore/keystore";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import { MfaPolicy, TMfaAssurance } from "../../models/mfa-policy";
import { TokenType } from "../../models/one-time-token";
import { User } from "../../models/user";
import { TMfaLockoutCache, TMfaLockoutStores } from "../dependencies";
import { TOneTimeTokenService } from "../one-time-tokens/service";

const STEP_UP_MFA_MAX_ATTEMPTS = 5;

export type TMfaLockoutConfig = {
  // SITE_URL: the unlock email links back to it.
  siteUrl?: string;
};

export type TMfaLockoutService = {
  // Counts a failed sign-in MFA attempt, escalates the account lock when it tipped one, and sends the unlock email when
  // the account just locked for good. Returns the user as it is after.
  handleFailedMfaAttempt(userId: string): Promise<User>;
  // After a successful verification.
  resetMfaLockStatus(userId: string): Promise<void>;
  // Spends the unlock email's token and lifts both kinds of lock.
  unlockUser(userId: string, token: string): Promise<void>;
  // Refuses while the user is inside a step-up lockout window. Held in the key store, so it clears itself.
  enforceStepUpMfaLockStatus(userId: string): Promise<void>;
  // Claims one step-up attempt before the code is checked, so a burst of concurrent guesses cannot all slip past the
  // cap: the counter is atomic, so only the first few reach validation.
  reserveStepUpMfaAttempt(userId: string): Promise<void>;
  resetStepUpMfaLockStatus(userId: string): Promise<void>;
  // Marks that this login session just proved a second factor. Keyed by session, never by user alone, so one session's
  // proof never unlocks an older or stolen one.
  recordRecentMfaAuth(userId: string, tokenVersionId: string, assurance: TMfaAssurance): Promise<void>;
  clearRecentMfaAuth(userId: string, tokenVersionId: string): Promise<void>;
  hasRecentMfaAuth(userId: string, tokenVersionId: string, acceptedMfaMethods: MfaMethod[]): Promise<boolean>;
};

const throwStepUpMfaLocked = (remainingSeconds: number): never => {
  const timeDisplay =
    remainingSeconds > 60 ? `${Math.ceil(remainingSeconds / 60)} minutes` : `${Math.ceil(remainingSeconds)} seconds`;
  throw new PermissionDeniedError({
    name: "UserLocked",
    message: `Too many failed MFA attempts. Try again after ${timeDisplay}.`
  });
};

export class MfaLockoutService implements TMfaLockoutService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TMfaLockoutStores>,
    private readonly lockoutCache: TMfaLockoutCache,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly mailer: TDomainMailer,
    private readonly config: TMfaLockoutConfig
  ) {}

  private processFailedAttempt(userId: string): Promise<User> {
    return this.transactionRunner.run(async ({ stores }) => {
      const user = await stores.userStore.incrementFailedMfaAttempts(userId);
      if (!user) throw new EntityNotFoundError({ message: "User not found" });
      return user.escalateMfaLock() ? stores.userStore.saveMfaLock(user) : user;
    });
  }

  // Debounced, and guarded by a lock so concurrent failures do not fan out into duplicate emails.
  private async sendUnlockEmail(user: User): Promise<void> {
    if (!user.isPermanentlyLocked || !user.email) return;

    const lock = await this.lockoutCache.tryLockUnlockEmail(user.id);
    if (!lock) return;
    try {
      if (await this.lockoutCache.isUnlockEmailSent(user.id)) return;

      const unlockToken = await this.oneTimeTokenService.issue({ type: TokenType.TOKEN_USER_UNLOCK, userId: user.id });
      await this.mailer.sendMail({
        template: SmtpTemplates.UnlockAccount,
        subjectLine: "Unlock your Infisical account",
        recipients: [user.email],
        substitutions: { token: unlockToken, callback_url: `${this.config.siteUrl}/api/v1/user/${user.id}/unlock` }
      });
      await this.lockoutCache.markUnlockEmailSent(user.id);
    } catch (error) {
      logger.error(error, "Failed to send unlock email");
    } finally {
      await lock.release();
    }
  }

  async handleFailedMfaAttempt(userId: string): Promise<User> {
    const user = await this.processFailedAttempt(userId);
    await this.sendUnlockEmail(user);
    return user;
  }

  resetMfaLockStatus(userId: string): Promise<void> {
    return this.transactionRunner.run(({ stores }) => stores.userStore.resetMfaFailures(userId));
  }

  async unlockUser(userId: string, token: string): Promise<void> {
    await this.oneTimeTokenService.consume({ type: TokenType.TOKEN_USER_UNLOCK, userId, code: token });
    await this.transactionRunner.run(({ stores }) => stores.userStore.unlock(userId));
  }

  async enforceStepUpMfaLockStatus(userId: string): Promise<void> {
    const remainingSeconds = await this.lockoutCache.findStepUpLockoutSeconds(userId);
    if (remainingSeconds > 0) throwStepUpMfaLocked(remainingSeconds);
  }

  async reserveStepUpMfaAttempt(userId: string): Promise<void> {
    const attempts = await this.lockoutCache.countStepUpAttempt(userId);
    if (attempts > STEP_UP_MFA_MAX_ATTEMPTS) {
      await this.lockoutCache.lockStepUp(userId);
      throwStepUpMfaLocked(KeyStoreTtls.StepUpMfaLockoutInSeconds);
    }
  }

  resetStepUpMfaLockStatus(userId: string): Promise<void> {
    return this.lockoutCache.clearStepUp(userId);
  }

  recordRecentMfaAuth(userId: string, tokenVersionId: string, assurance: TMfaAssurance): Promise<void> {
    return this.lockoutCache.putRecentAuth(userId, tokenVersionId, assurance);
  }

  clearRecentMfaAuth(userId: string, tokenVersionId: string): Promise<void> {
    return this.lockoutCache.deleteRecentAuth(userId, tokenVersionId);
  }

  async hasRecentMfaAuth(userId: string, tokenVersionId: string, acceptedMfaMethods: MfaMethod[]): Promise<boolean> {
    const assurance = await this.lockoutCache.findRecentAuth(userId, tokenVersionId);
    return MfaPolicy.isProofAccepted(assurance, acceptedMfaMethods);
  }
}
