import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { crypto } from "@app/lib/crypto/cryptography";
import { chunkArray } from "@app/lib/fn/array";

import {
  FailedAttemptOutcome,
  OneTimeToken,
  TokenType,
  TOneTimeCodeFormat,
  TOneTimeTokenRecord
} from "../../models/one-time-token";
import { TEmailSignupOtpCache, TNewOneTimeToken, TOneTimeTokenStore, TOneTimeTokenStores } from "../dependencies";

export type TOneTimeTokenConfig = {
  // AUTH_SECRET: the HMAC pepper for signup codes.
  authSecret: string;
  // SALT_ROUNDS for the stored token hashes.
  saltRounds: number;
  // How long a signup code lasts.
  emailSignupOtpTtlInSeconds: number;
};

export type TIssueOneTimeTokenInput = {
  type: TokenType;
  userId: string;
  orgId?: string;
  aliasId?: string;
  payload?: string;
};

export type TOneTimeTokenService = {
  // Replaces the user's token of this type (and org) and returns the code to send. Only its hash is stored.
  issue(input: TIssueOneTimeTokenInput): Promise<string>;
  // The same for many users, in chunks of one transaction each, so a large batch holds one connection at a time.
  issueMany(
    inputs: (TIssueOneTimeTokenInput & { orgId: string })[]
  ): Promise<{ userId: string; orgId: string; token: string }[]>;
  // Deletes the token when the code matches and returns it. A wrong code uses up a try, if the token counts them.
  consume(input: {
    type: TokenType;
    userId: string;
    orgId?: string;
    code: string;
  }): Promise<TOneTimeTokenRecord | undefined>;
  // A six-digit code for an email that has no account yet, keyed by the email's hash.
  issueEmailSignupOtp(emailHash: string): Promise<string>;
  consumeEmailSignupOtp(email: string, code: string): Promise<void>;
};

// Each insert row binds a handful of values, so a chunk this size stays well under Postgres's bind parameter limit.
const ISSUE_CHUNK_SIZE = 1000;

const SIGNUP_OTP_TRIES = 3;

// Compared against when no token exists, so a missing token takes as long as a wrong code.
const DUMMY_HASH = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const invalidToken = () => new RuleViolationError({ message: "Invalid token" });

const invalidSignupOtp = () => new AuthenticationRefusedError({ message: "Invalid token", name: "InvalidToken" });

const generateCode = (format: TOneTimeCodeFormat): string =>
  format.kind === "six-digit"
    ? String(crypto.randomInt(10 ** 5, 10 ** 6 - 1))
    : crypto.randomBytes(format.bytes).toString("hex");

export class OneTimeTokenService implements TOneTimeTokenService {
  constructor(
    private readonly oneTimeTokenStore: TOneTimeTokenStore,
    private readonly transactionRunner: TTransactionRunner<TOneTimeTokenStores>,
    private readonly emailSignupOtpCache: TEmailSignupOtpCache,
    private readonly config: TOneTimeTokenConfig
  ) {}

  async issue(input: TIssueOneTimeTokenInput): Promise<string> {
    const { token, row } = await this.prepare(input);
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.oneTimeTokenStore.delete({ type: row.type, userId: row.userId, orgId: row.orgId });
      await stores.oneTimeTokenStore.insertMany([row]);
    });
    return token;
  }

  async issueMany(
    inputs: (TIssueOneTimeTokenInput & { orgId: string })[]
  ): Promise<{ userId: string; orgId: string; token: string }[]> {
    const issued: { userId: string; orgId: string; token: string }[] = [];
    for (const chunk of chunkArray(inputs, ISSUE_CHUNK_SIZE)) {
      // Hashing is CPU-bound and holds no connection, so it runs before the transaction opens.
      // eslint-disable-next-line no-await-in-loop
      const prepared = await Promise.all(chunk.map((input) => this.prepare(input)));
      // eslint-disable-next-line no-await-in-loop
      await this.transactionRunner.run(async ({ stores }) => {
        await stores.oneTimeTokenStore.deleteMany(chunk.map(({ type, userId, orgId }) => ({ type, userId, orgId })));
        await stores.oneTimeTokenStore.insertMany(prepared.map(({ row }) => row));
      });
      issued.push(...chunk.map(({ userId, orgId }, i) => ({ userId, orgId, token: prepared[i].token })));
    }
    return issued;
  }

  async consume({
    type,
    userId,
    orgId,
    code
  }: {
    type: TokenType;
    userId: string;
    orgId?: string;
    code: string;
  }): Promise<TOneTimeTokenRecord | undefined> {
    const key = { type, userId, orgId: orgId || null };
    const token = await this.oneTimeTokenStore.find(key, { readFrom: ReadFrom.Primary });

    // The hash comparison runs whether or not a token exists, before any of the checks below.
    const isValidCode = await crypto.hashing().compareHash(code, token?.tokenHash ?? DUMMY_HASH);

    if (!token) throw invalidToken();

    if (token.isExpired()) {
      await this.oneTimeTokenStore.delete(key);
      throw invalidToken();
    }

    if (!isValidCode) {
      const outcome = token.failedAttemptOutcome();
      if (outcome === FailedAttemptOutcome.Exhausted) await this.oneTimeTokenStore.delete(key);
      if (outcome === FailedAttemptOutcome.Decremented) await this.oneTimeTokenStore.decrementTries(key);
      throw invalidToken();
    }

    const [deleted] = await this.oneTimeTokenStore.delete(key);
    return deleted?.toJSON();
  }

  async issueEmailSignupOtp(emailHash: string): Promise<string> {
    const token = generateCode({ kind: "six-digit" });
    const ttlInSeconds = this.config.emailSignupOtpTtlInSeconds;
    await this.emailSignupOtpCache.put(
      emailHash,
      {
        tokenHash: this.hmac(token),
        triesLeft: SIGNUP_OTP_TRIES,
        expiresAt: Date.now() + ttlInSeconds * 1000
      },
      ttlInSeconds
    );
    return token;
  }

  async consumeEmailSignupOtp(email: string, code: string): Promise<void> {
    const emailHash = this.hmac(email);
    // Under a lock, so concurrent guesses can't each see the same tries left.
    await this.emailSignupOtpCache.withLock(emailHash, async () => {
      const computedHash = this.hmac(code);
      const otp = await this.emailSignupOtpCache.find(emailHash);
      if (!otp) {
        // Compared anyway, so a missing code takes as long as a wrong one.
        crypto.nativeCrypto.timingSafeEqual(Buffer.from(computedHash, "hex"), Buffer.from("0".repeat(64), "hex"));
        throw invalidSignupOtp();
      }

      const isValidCode = crypto.nativeCrypto.timingSafeEqual(
        Buffer.from(computedHash, "hex"),
        Buffer.from(otp.tokenHash, "hex")
      );

      if (Date.now() > otp.expiresAt) {
        await this.emailSignupOtpCache.delete(emailHash);
        throw invalidSignupOtp();
      }

      if (!isValidCode) {
        const triesLeft = otp.triesLeft - 1;
        if (triesLeft <= 0) {
          await this.emailSignupOtpCache.delete(emailHash);
        } else {
          const remainingTtlInSeconds = Math.max(1, Math.ceil((otp.expiresAt - Date.now()) / 1000));
          await this.emailSignupOtpCache.put(emailHash, { ...otp, triesLeft }, remainingTtlInSeconds);
        }
        throw invalidSignupOtp();
      }

      await this.emailSignupOtpCache.delete(emailHash);
    });
  }

  private hmac(value: string): string {
    return crypto.nativeCrypto.createHmac("sha256", this.config.authSecret).update(value).digest("hex");
  }

  private async prepare({
    type,
    userId,
    orgId,
    aliasId,
    payload
  }: TIssueOneTimeTokenInput): Promise<{ token: string; row: TNewOneTimeToken }> {
    const policy = OneTimeToken.policyFor(type);
    const token = generateCode(policy.format);
    const tokenHash = await crypto.hashing().createHash(token, this.config.saltRounds);
    return {
      token,
      row: {
        type,
        userId,
        orgId: orgId || null,
        tokenHash,
        expiresAt: new Date(Date.now() + policy.lifetimeMs),
        triesLeft: policy.triesLeft,
        aliasId,
        payload
      }
    };
  }
}
