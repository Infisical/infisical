import { PermissionDeniedError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto/cryptography";

import { InstanceSetupErrorName } from "./instance-setup-plan";

const sha256 = (value: string) => crypto.nativeCrypto.createHash("sha256").update(value).digest();

// INSTANCE_SETUP_TOKEN: stops a stranger from claiming a fresh instance first.
export class SetupToken {
  private constructor(private readonly expected: string | undefined) {}

  static of(configured: string | undefined): SetupToken {
    return new SetupToken(configured || undefined);
  }

  // Hash both sides so the compare can't leak the token's length.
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
