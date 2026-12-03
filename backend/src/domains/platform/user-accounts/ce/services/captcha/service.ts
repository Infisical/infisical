import { RuleViolationError } from "@app/domains/lib/errors";

import { TCaptchaClient } from "../dependencies";

export type TCaptchaConfig = {
  // CAPTCHA_SECRET and CAPTCHA_SITE_KEY. Captcha is off unless the instance configures them.
  secret?: string;
  siteKey?: string;
};

export type TCaptchaService = {
  // After this many failed password attempts a sign-in has to solve a captcha, when the instance has one.
  verifyLoginCaptcha(consecutiveFailedPasswordAttempts?: number | null, captchaToken?: string): Promise<void>;
  // For the unauthenticated endpoints that mail a caller-chosen address: every request has to solve one.
  verifyPublicEmailCaptcha(captchaToken?: string): Promise<void>;
};

const FAILED_ATTEMPTS_BEFORE_CAPTCHA = 10;

export class CaptchaService implements TCaptchaService {
  constructor(
    private readonly client: TCaptchaClient,
    private readonly config: TCaptchaConfig
  ) {}

  async verifyLoginCaptcha(consecutiveFailedPasswordAttempts?: number | null, captchaToken?: string) {
    if (
      !consecutiveFailedPasswordAttempts ||
      consecutiveFailedPasswordAttempts < FAILED_ATTEMPTS_BEFORE_CAPTCHA ||
      !this.config.secret
    ) {
      return;
    }

    if (!captchaToken) {
      throw new RuleViolationError({
        name: "Captcha Required",
        message: "Accomplish the required captcha by logging in via Web"
      });
    }

    await this.assertAccepted(captchaToken);
  }

  async verifyPublicEmailCaptcha(captchaToken?: string) {
    if (!this.config.secret || !this.config.siteKey) return;

    if (!captchaToken) {
      throw new RuleViolationError({ name: "Captcha Required", message: "Complete the captcha to continue" });
    }

    await this.assertAccepted(captchaToken);
  }

  private async assertAccepted(captchaToken: string) {
    if (!(await this.client.verify(captchaToken))) {
      throw new RuleViolationError({
        name: "Invalid Captcha",
        message: "Captcha verification failed. Please try again."
      });
    }
  }
}
