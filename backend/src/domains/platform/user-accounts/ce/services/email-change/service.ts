import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { sendMailOrThrow, SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { EmailAddress } from "../../models/email-address";
import { TokenType } from "../../models/one-time-token";
import { User } from "../../models/user";
import { TEmailChangeStores, TManagedEmailPolicy, TUserStore } from "../dependencies";
import { TOneTimeTokenService } from "../one-time-tokens/service";
import { TSessionService } from "../sessions/service";

export type TEmailChangeConfig = { isCloud: boolean };

// Changing an email is two proofs: control of the current address (a code mailed there), then of the new one (a code
// mailed there). Whether the new address already has an account is only ever told to that address.
export type TEmailChangeService = {
  // Step 1: mails a code to the current address, naming the address it would change to.
  requestChange(input: { userId: string; newEmail: string }): Promise<{ success: true; message: string }>;
  // Step 2: the current address proved, mails the new one a code (or tells its owner the address is taken).
  verifyCurrentEmail(input: { userId: string; otpCode: string }): Promise<{ success: true; newEmail: string }>;
  // Step 3: the new address proved, changes the email and username, drops the identity provider aliases and signs the
  // user out everywhere.
  updateEmail(input: { userId: string; newEmail: string; otpCode: string }): Promise<User>;
};

const STEP_REQUEST = "RequestEmailChangeOTP";
const STEP_VERIFY_CURRENT = "VerifyCurrentEmailOTP";
const STEP_UPDATE = "UpdateUserEmail";

// Every answer takes at least this long, so response timing can't disclose whether an address already has an account.
const MINIMUM_RESPONSE_MS = 2000;

const padResponseTime = async (startedAt: number) => {
  const remaining = MINIMUM_RESPONSE_MS - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, remaining);
    });
  }
};

const invalidCode = (step: string) => new RuleViolationError({ message: "Invalid verification code", name: step });

export class EmailChangeService implements TEmailChangeService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly transactionRunner: TTransactionRunner<TEmailChangeStores>,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly sessionService: TSessionService,
    private readonly managedEmailPolicy: TManagedEmailPolicy,
    private readonly mailer: TDomainMailer,
    private readonly config: TEmailChangeConfig
  ) {}

  async requestChange({ userId, newEmail }: { userId: string; newEmail: string }) {
    const startedAt = Date.now();
    const address = EmailAddress.parse(newEmail);
    address.assertNotDisposable(STEP_REQUEST);

    const user = await this.findUser(userId, STEP_REQUEST);
    user.assertEmailChangeable(STEP_REQUEST);
    user.assertCanRequestEmailChange(address, STEP_REQUEST);
    await this.assertNotManaged(user, STEP_REQUEST);

    // Availability of the new address is deliberately not checked here: this step behaves the same whether or not it is
    // taken. The current address owner must approve before anything is sent to the new one.
    const code = await this.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP,
      userId,
      payload: address.value
    });

    const currentEmail = user.email as string;
    await sendMailOrThrow(
      this.mailer,
      {
        template: SmtpTemplates.EmailChangeRequestNotification,
        subjectLine: "Confirm your Infisical email change",
        recipients: [currentEmail],
        substitutions: { currentEmail, requestedEmail: address.value, code }
      },
      this.config
    );

    await padResponseTime(startedAt);
    return { success: true as const, message: "Verification code sent to current email address" };
  }

  async verifyCurrentEmail({ userId, otpCode }: { userId: string; otpCode: string }) {
    const startedAt = Date.now();
    const user = await this.findUser(userId, STEP_VERIFY_CURRENT);
    user.assertEmailChangeable(STEP_VERIFY_CURRENT);
    await this.assertNotManaged(user, STEP_VERIFY_CURRENT);

    const newEmail = await this.consumePayload(
      TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP,
      userId,
      otpCode,
      STEP_VERIFY_CURRENT
    );

    // Control of the current address is proven, so only now is the new one looked up. The answer is the same either way
    // and is disclosed only to the new address: its owner already knows whether they have an account.
    if (await this.userStore.findByUsername(newEmail, { readFrom: ReadFrom.Primary })) {
      await sendMailOrThrow(
        this.mailer,
        {
          template: SmtpTemplates.EmailChangeExistingAccount,
          subjectLine: "Email Change Request for Your Infisical Account",
          recipients: [newEmail],
          substitutions: { email: newEmail }
        },
        this.config
      );
    } else {
      const code = await this.oneTimeTokenService.issue({
        type: TokenType.TOKEN_EMAIL_CHANGE_OTP,
        userId,
        payload: newEmail
      });
      await sendMailOrThrow(
        this.mailer,
        {
          template: SmtpTemplates.EmailVerification,
          subjectLine: "Infisical email change verification",
          recipients: [newEmail],
          substitutions: { code }
        },
        this.config
      );
    }

    await padResponseTime(startedAt);
    return { success: true as const, newEmail };
  }

  async updateEmail({
    userId,
    newEmail: unsanitizedEmail,
    otpCode
  }: {
    userId: string;
    newEmail: string;
    otpCode: string;
  }) {
    const address = EmailAddress.parse(unsanitizedEmail);

    const current = await this.findUser(userId, STEP_UPDATE);
    current.assertEmailChangeable(STEP_UPDATE);
    await this.assertNotManaged(current, STEP_UPDATE);

    const tokenEmail = await this.consumePayload(TokenType.TOKEN_EMAIL_CHANGE_OTP, userId, otpCode, STEP_UPDATE);
    if (tokenEmail !== address.value) throw invalidCode(STEP_UPDATE);

    const unavailable = () => new RuleViolationError({ message: "Email is no longer available", name: STEP_UPDATE });
    const changed = await this.transactionRunner.run(async ({ stores }) => {
      if (await stores.userStore.findByUsername(address.value)) throw unavailable();

      const user = await stores.userStore.findById(userId);
      if (!user) throw this.notFound(userId, STEP_UPDATE);
      user.changeEmail(address);
      await stores.userAliasStore.deleteByUserId(userId);
      try {
        return await stores.userStore.saveEmail(user);
      } catch (error) {
        // Another account can take the address after the check above; answer as the check would have.
        if (error instanceof StateConflictError) throw unavailable();
        throw error;
      }
    });

    await this.sessionService.revokeAllSessions(userId);
    return changed;
  }

  private async findUser(userId: string, step: string): Promise<User> {
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw this.notFound(userId, step);
    return user;
  }

  // eslint-disable-next-line class-methods-use-this
  private notFound(userId: string, step: string) {
    return new EntityNotFoundError({ message: `User with ID '${userId}' not found`, name: step });
  }

  private async assertNotManaged(user: User, step: string) {
    const reason = await this.managedEmailPolicy.findManagedEmailReason({ userId: user.id, username: user.username });
    if (reason) throw new RuleViolationError({ message: reason, name: step });
  }

  private async consumePayload(type: TokenType, userId: string, code: string, step: string): Promise<string> {
    let token;
    try {
      token = await this.oneTimeTokenService.consume({ type, userId, code });
    } catch {
      throw invalidCode(step);
    }
    if (!token?.payload) throw invalidCode(step);
    return token.payload;
  }
}
