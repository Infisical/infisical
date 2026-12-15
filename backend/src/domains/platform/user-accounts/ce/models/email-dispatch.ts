import { crypto } from "@app/lib/crypto/cryptography";
import { normalizeEmail } from "@app/lib/validator";

// Each purpose has its own throttles, so a signup cooldown never blocks a recovery email.
export enum EmailDispatchPurpose {
  Signup = "signup",
  AccountRecovery = "account-recovery"
}

const hmac = (value: string, pepper: string): string =>
  crypto.nativeCrypto.createHmac("sha256", pepper).update(value).digest("hex");

// A mailbox as the abuse throttles see it. The literal address keys the one-time code, while every throttle keys on the
// normalized address (case, dots and `+tags` folded away), or varying one character would sidestep the cooldown. Only
// HMACs are kept, never the address or the source IP.
export class MailboxAddress {
  private constructor(
    private readonly literalHash: string,
    private readonly normalizedHash: string
  ) {}

  static of(email: string, pepper: string): MailboxAddress {
    return new MailboxAddress(hmac(email, pepper), hmac(normalizeEmail(email), pepper));
  }

  static hashSource(source: string, pepper: string): string {
    return hmac(source, pepper);
  }

  get emailHash(): string {
    return this.literalHash;
  }

  get mailboxHash(): string {
    return this.normalizedHash;
  }
}
