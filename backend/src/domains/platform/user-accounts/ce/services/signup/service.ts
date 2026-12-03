import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { sendMailOrThrow, SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { SignUpRefusal, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import type { AuthModeSignUpTokenPayload } from "@app/services/auth/auth-type";

import { EmailDispatchPurpose } from "../../models/email-dispatch";
import { OnboardingAnswers } from "../../models/onboarding-answers";
import { TokenType } from "../../models/one-time-token";
import { User } from "../../models/user";
import { TCaptchaService } from "../captcha/service";
import {
  TEmailDispatchMetrics,
  TOnboardingResponseStore,
  TSignupStores,
  TSsoEnforcedDomains,
  TUserAliasStore,
  TUserStore
} from "../dependencies";
import { TEmailDispatchService } from "../email-dispatch/service";
import { TOneTimeTokenService } from "../one-time-tokens/service";

export type TSignupConfig = {
  siteUrl?: string;
  isCloud: boolean;
  authSecret: string;
  signupTokenLifetime: string;
};

export type TSignupService = {
  // Mails a signup code to the address. An address whose account already finished signing up gets a note instead, so
  // the answer never tells whether an account exists. Returns how long until another code can be asked for.
  beginEmailSignup(input: { email: string; ip: string; captchaToken?: string }): Promise<{ cooldownSeconds: number }>;
  // Spends the code and creates the account it was for (or takes the one an earlier flow created), then issues the
  // signup token that completing the account takes.
  verifyEmailSignup(input: { email: string; code: string }): Promise<{ user: User; token: string }>;
  // Mails a new code proving the address of a signup an identity provider started, named by its signup token. Refuses
  // an address already verified.
  sendEmailVerificationCode(signupToken: string): Promise<void>;
  // Merges what a signup answered while onboarding into its one row for the org.
  recordOnboardingResponse(input: {
    userId: string;
    orgId: string;
    selectedProducts?: string[];
    launchDestination?: string;
    attributionSource?: string;
  }): Promise<void>;
  within(tx: TTransaction): TSignupTransaction;
};

// For completing an account (legacy `completeAccount`), which creates the user's org in the same transaction.
export type TSignupTransaction = {
  // Names the person, sets the password and accepts the account.
  completeEmailSignup(input: {
    userId: string;
    firstName: string;
    lastName?: string;
    hashedPassword: string;
  }): Promise<User>;
  // The code a provider's signup sent proved the address: verifies the alias and the account, and accepts it.
  confirmProviderSignup(input: { userId: string; aliasId: string; authMethod: string }): Promise<User>;
};

const invalidToken = () => new RuleViolationError({ message: "Invalid token" });

// validateEmail throws the legacy error class; a domain answers with its own kind, same message and status.
const assertValidEmail = (email: string) => {
  try {
    validateEmail(email);
  } catch (error) {
    throw new RuleViolationError({ message: (error as Error).message });
  }
};

export class SignupService implements TSignupService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly userAliasStore: TUserAliasStore,
    private readonly transactionRunner: TTransactionRunner<TSignupStores>,
    private readonly onboardingResponseStore: TOnboardingResponseStore,
    private readonly oneTimeTokenService: Pick<
      TOneTimeTokenService,
      "issue" | "issueEmailSignupOtp" | "consumeEmailSignupOtp"
    >,
    private readonly emailDispatchService: TEmailDispatchService,
    private readonly captchaService: Pick<TCaptchaService, "verifyPublicEmailCaptcha">,
    private readonly emailDispatchMetrics: TEmailDispatchMetrics,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getSignUpPolicy">,
    private readonly ssoEnforcedDomains: TSsoEnforcedDomains,
    private readonly mailer: TDomainMailer,
    private readonly config: TSignupConfig
  ) {}

  async beginEmailSignup({
    email,
    ip,
    captchaToken
  }: {
    email: string;
    ip: string;
    captchaToken?: string;
  }): Promise<{ cooldownSeconds: number }> {
    const signUpRefusal = (await this.instanceConfigService.getSignUpPolicy()).refusalFor(email);
    if (signUpRefusal === SignUpRefusal.Closed) {
      throw new PermissionDeniedError({ message: "Signup's are disabled" });
    }
    if (signUpRefusal === SignUpRefusal.DomainNotAllowed) {
      throw new PermissionDeniedError({ message: `Email with a domain (@${email.split("@")[1]}) is not supported` });
    }

    const sanitizedEmail = sanitizeEmail(email);
    assertValidEmail(sanitizedEmail);
    const purpose = EmailDispatchPurpose.Signup;

    try {
      await this.captchaService.verifyPublicEmailCaptcha(captchaToken);
    } catch (error) {
      this.emailDispatchMetrics.recordRequest({ purpose, email: sanitizedEmail, outcome: "captcha-rejected" });
      throw error;
    }

    if (isDisposableEmail(sanitizedEmail)) {
      throw new RuleViolationError({ message: "Disposable email addresses cannot be used to sign up" });
    }

    const { emailHash, mailboxHash, cooldownSeconds } = await this.emailDispatchService.checkMailboxCooldown({
      purpose,
      email: sanitizedEmail
    });
    const { isNewSource, isNewMailbox } = await this.emailDispatchService.probeTraffic({ purpose, mailboxHash, ip });
    if (isNewSource) this.emailDispatchMetrics.recordDistinct({ purpose, dimension: "source" });
    if (isNewMailbox) this.emailDispatchMetrics.recordDistinct({ purpose, dimension: "mailbox" });

    // A password account on a domain an SSO-enforcing org verified would compete with that org's identity provider for
    // the address, so it is refused. Domain ownership isn't secret, so saying so discloses nothing.
    const emailDomain = sanitizedEmail.split("@")?.[1];
    if (emailDomain && (await this.ssoEnforcedDomains.isDomainSsoEnforced(emailDomain))) {
      throw new RuleViolationError({
        message:
          "Your organization requires single sign-on. Please sign in through your identity provider instead of email and password."
      });
    }

    await this.emailDispatchService.startMailboxCooldown({ purpose, mailboxHash });

    const existingUser = await this.userStore.findByUsername(sanitizedEmail);

    if (!(await this.emailDispatchService.consumeMailboxAllowance({ purpose, mailboxHash }))) {
      this.emailDispatchMetrics.recordRequest({ purpose, email: sanitizedEmail, outcome: "mailbox-capped" });
      return { cooldownSeconds };
    }

    if (existingUser?.isAccepted) {
      // A note instead of a refusal, so the answer doesn't tell whether the account exists; a failed send is swallowed
      // for the same reason.
      await this.mailer
        .sendMail({
          template: SmtpTemplates.SignupExistingAccount,
          subjectLine: "Sign-up Request for Your Infisical Account",
          recipients: [sanitizedEmail],
          substitutions: {
            email: sanitizedEmail,
            loginUrl: `${this.config.siteUrl}/login`,
            resetPasswordUrl: `${this.config.siteUrl}/account-recovery`
          }
        })
        .catch((error) =>
          logger.error(error, "Failed to send existing account email, swallowing to prevent user enumeration")
        );
      this.emailDispatchMetrics.recordRequest({ purpose, email: sanitizedEmail, outcome: "existing-account" });
      return { cooldownSeconds };
    }

    const code = await this.oneTimeTokenService.issueEmailSignupOtp(emailHash);
    await sendMailOrThrow(
      this.mailer,
      {
        template: SmtpTemplates.SignupEmailVerification,
        subjectLine: `Infisical confirmation code: ${code}`,
        recipients: [sanitizedEmail],
        substitutions: { code }
      },
      this.config
    );
    this.emailDispatchMetrics.recordRequest({ purpose, email: sanitizedEmail, outcome: "sent" });
    return { cooldownSeconds };
  }

  async verifyEmailSignup({ email, code }: { email: string; code: string }): Promise<{ user: User; token: string }> {
    if (!(await this.instanceConfigService.getSignUpPolicy()).isOpen()) {
      throw new PermissionDeniedError({ message: "Signup's are disabled" });
    }

    const sanitizedEmail = sanitizeEmail(email);
    assertValidEmail(sanitizedEmail);

    await this.oneTimeTokenService.consumeEmailSignupOtp(sanitizedEmail, code);
    await this.emailDispatchService.clearMailboxThrottle({
      purpose: EmailDispatchPurpose.Signup,
      mailboxHash: this.emailDispatchService.hashAddress(sanitizedEmail).mailboxHash
    });

    // The account is created only once the code proved the address.
    let user = await this.userStore.findByUsername(sanitizedEmail);
    if (!user) {
      user = await this.userStore.insert(User.signedUp(sanitizedEmail));
    } else if (!user.isAccepted) {
      // An account an invitation or an earlier signup flow created.
      user.markEmailVerified();
      user = await this.userStore.saveVerification(user);
    } else {
      // Starting the signup already turned an accepted account away; this is the same refusal, kept as it always was.
      throw new Error("Invalid or expired verification request");
    }

    const token = crypto
      .jwt()
      .sign({ authTokenType: AuthTokenType.SIGNUP_TOKEN, userId: user.id.toString() }, this.config.authSecret, {
        expiresIn: this.config.signupTokenLifetime as never
      });
    return { user, token };
  }

  async recordOnboardingResponse({
    userId,
    orgId,
    selectedProducts,
    launchDestination,
    attributionSource
  }: {
    userId: string;
    orgId: string;
    selectedProducts?: string[];
    launchDestination?: string;
    attributionSource?: string;
  }): Promise<void> {
    const answers = OnboardingAnswers.from({ selectedProducts, launchDestination, attributionSource });
    if (!answers) return;
    await this.onboardingResponseStore.merge({ userId, orgId, answers });
  }

  async sendEmailVerificationCode(signupToken: string): Promise<void> {
    // An invalid signature or an expired token throws the JWT library's own error, which the HTTP layer answers.
    const { aliasId, userId, authTokenType } = crypto
      .jwt()
      .verify(signupToken, this.config.authSecret) as AuthModeSignUpTokenPayload;
    if (authTokenType !== AuthTokenType.SIGNUP_TOKEN) {
      throw new RuleViolationError({ message: "The request is invalid", name: "Invalid auth token type" });
    }

    const user = await this.userStore.findById(userId);
    if (!user) throw invalidToken();

    let { isEmailVerified } = user;
    if (aliasId) {
      const alias = await this.userAliasStore.findOfUser({ id: aliasId, userId: user.id });
      if (!alias) {
        throw new EntityNotFoundError({
          message: "The requested entity is not found",
          name: `User alias with ID '${aliasId}' not found`
        });
      }
      isEmailVerified = alias.isEmailVerified;
    }

    if (!user.email) throw invalidToken();
    if (isEmailVerified) throw new RuleViolationError({ message: "The request is invalid", name: "Invalid token" });

    const code = await this.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_VERIFICATION,
      userId: user.id,
      aliasId
    });
    await this.mailer.sendMail({
      template: SmtpTemplates.EmailVerification,
      subjectLine: `Infisical confirmation code: ${code}`,
      recipients: [user.email],
      substitutions: { code }
    });
  }

  within(tx: TTransaction): TSignupTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      completeEmailSignup: ({ userId, firstName, lastName, hashedPassword }) =>
        runner.run(async ({ stores }) => {
          const user = await stores.userStore.findById(userId);
          if (!user) throw invalidToken();
          user.completeSignup({ firstName, lastName, hashedPassword });
          return stores.userStore.saveSignupCompletion(user);
        }),
      confirmProviderSignup: ({ userId, aliasId, authMethod }) =>
        runner.run(async ({ stores }) => {
          const user = await stores.userStore.findById(userId);
          const alias = await stores.userAliasStore.findOfUser({ id: aliasId, userId });
          if (!user || !alias) throw invalidToken();
          alias.markEmailVerified();
          await stores.userAliasStore.saveEmailVerified(alias);
          user.confirmProviderSignup(authMethod);
          return stores.userStore.saveProviderVerification(user);
        })
    };
  }
}
