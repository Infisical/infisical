import { PermissionDeniedError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto/cryptography";

import { InstanceSetupErrorName } from "./instance-setup-plan";

const sha256 = (value: string) => crypto.nativeCrypto.createHash("sha256").update(value).digest();

// The secret an operator may require (INSTANCE_SETUP_TOKEN) before anyone can set the instance up, so a freshly
// deployed instance cannot be claimed by whoever reaches it first.
export class SetupToken {
  private constructor(private readonly expected: string | undefined) {}

  // No configured token means setup is open.
  static of(configured: string | undefined): SetupToken {
    return new SetupToken(configured || undefined);
  }

  // Compares digests in constant time, so neither the token nor its length leaks through timing.
  assertMatches(provided: string | undefined): void {
    if (!this.expected) return;
    const matches =
      Boolean(provided) && crypto.nativeCrypto.timingSafeEqual(sha256(this.expected), sha256((provided ?? "").trim()));
    if (!matches) {
      throw new PermissionDeniedError({
        name: InstanceSetupErrorName.InvalidSetupToken,
        message: "The setup token is missing or incorrect."
      });
    }
  }
}
