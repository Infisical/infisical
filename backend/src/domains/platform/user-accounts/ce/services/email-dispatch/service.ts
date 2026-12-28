import { RuleViolationError } from "@app/domains/lib/errors";

import { EmailDispatchPurpose, MailboxAddress } from "../../models/email-dispatch";
import { TCaptchaService } from "../captcha/service";
import { TEmailDispatchCache, TEmailDispatchMetrics } from "../dependencies";

export type TEmailDispatchConfig = {
  // AUTH_SECRET: the HMAC pepper, so the key store never holds an address or an IP.
  authSecret: string;
};

export type TEmailDispatchService = {
  // emailHash is the literal address (the signup code is keyed on it); mailboxHash is normalized (every throttle).
  hashAddress(email: string): { emailHash: string; mailboxHash: string };
  // Refuses while the mailbox is cooling down. Leaves no state behind.
  checkMailboxCooldown(input: {
    purpose: EmailDispatchPurpose;
    email: string;
  }): Promise<{ emailHash: string; mailboxHash: string; cooldownSeconds: number }>;
  // Arms the cooldown, refusing when another request armed it first.
  startMailboxCooldown(input: { purpose: EmailDispatchPurpose; mailboxHash: string }): Promise<void>;
  // Whether one more unconfirmed send to the mailbox is allowed within its window.
  consumeMailboxAllowance(input: { purpose: EmailDispatchPurpose; mailboxHash: string }): Promise<boolean>;
  // Once the mailbox's owner proved control of it, its cooldown and send count stop counting against it.
  clearMailboxThrottle(input: { purpose: EmailDispatchPurpose; email: string }): Promise<void>;
  // The public email endpoints' captcha. A refusal is recorded as a captcha-rejected request for the given address.
  verifyPublicEmailCaptcha(input: {
    purpose: EmailDispatchPurpose;
    email: string;
    captchaToken?: string;
  }): Promise<void>;
  // Records whether the source and the mailbox are new to this purpose, and returns it.
  probeTraffic(input: {
    purpose: EmailDispatchPurpose;
    mailboxHash: string;
    ip: string;
  }): Promise<{ isNewSource: boolean; isNewMailbox: boolean }>;
};

const MAX_UNCONFIRMED_SENDS_PER_MAILBOX = 5;

const cooldownActive = (remainingSeconds: number) =>
  new RuleViolationError({
    message: "Please wait before requesting another email",
    details: { cooldownSeconds: Math.max(1, remainingSeconds) }
  });

export class EmailDispatchService implements TEmailDispatchService {
  constructor(
    private readonly cache: TEmailDispatchCache,
    private readonly captchaService: TCaptchaService,
    private readonly emailDispatchMetrics: TEmailDispatchMetrics,
    private readonly config: TEmailDispatchConfig
  ) {}

  hashAddress(email: string) {
    const { emailHash, mailboxHash } = MailboxAddress.of(email, this.config.authSecret);
    return { emailHash, mailboxHash };
  }

  async checkMailboxCooldown({ purpose, email }: { purpose: EmailDispatchPurpose; email: string }) {
    const { emailHash, mailboxHash } = this.hashAddress(email);
    const remaining = await this.cache.findCooldownRemaining({ purpose, mailboxHash });
    if (remaining !== null) throw cooldownActive(remaining);
    return { emailHash, mailboxHash, cooldownSeconds: this.cache.cooldownSeconds };
  }

  async startMailboxCooldown(input: { purpose: EmailDispatchPurpose; mailboxHash: string }) {
    if (await this.cache.startCooldown(input)) return;
    throw cooldownActive((await this.cache.findCooldownRemaining(input)) ?? 0);
  }

  consumeMailboxAllowance(input: { purpose: EmailDispatchPurpose; mailboxHash: string }) {
    return this.cache.takeSendAllowance({ ...input, limit: MAX_UNCONFIRMED_SENDS_PER_MAILBOX });
  }

  clearMailboxThrottle({ purpose, email }: { purpose: EmailDispatchPurpose; email: string }) {
    return this.cache.clearMailbox({ purpose, mailboxHash: this.hashAddress(email).mailboxHash });
  }

  async verifyPublicEmailCaptcha({
    purpose,
    email,
    captchaToken
  }: {
    purpose: EmailDispatchPurpose;
    email: string;
    captchaToken?: string;
  }) {
    try {
      await this.captchaService.verifyPublicEmailCaptcha(captchaToken);
    } catch (error) {
      this.emailDispatchMetrics.recordRequest({ purpose, email, outcome: "captcha-rejected" });
      throw error;
    }
  }

  async probeTraffic({ purpose, mailboxHash, ip }: { purpose: EmailDispatchPurpose; mailboxHash: string; ip: string }) {
    const traffic = await this.cache.probeDistinct({
      purpose,
      mailboxHash,
      sourceHash: MailboxAddress.hashSource(ip, this.config.authSecret)
    });
    if (traffic.isNewSource) this.emailDispatchMetrics.recordDistinct({ purpose, dimension: "source" });
    if (traffic.isNewMailbox) this.emailDispatchMetrics.recordDistinct({ purpose, dimension: "mailbox" });
    return traffic;
  }
}
