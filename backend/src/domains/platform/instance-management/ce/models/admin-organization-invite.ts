import { RuleViolationError } from "@app/domains/lib/errors";
import { EmailAddress } from "@app/domains/platform/user-accounts/ce/module";
import { isDisposableEmail } from "@app/lib/validator";

// The admins an instance admin invites to a new org. Each address is invited once, however it was typed.
export class AdminOrganizationInvite {
  private constructor(readonly emails: readonly string[]) {}

  static create(emails: string[]): AdminOrganizationInvite {
    const unique = [...new Set(emails.map((email) => EmailAddress.normalize(email)))];
    if (isDisposableEmail(unique)) {
      throw new RuleViolationError({ name: "InviteUser", message: "Disposable emails are not allowed" });
    }
    const malformed = EmailAddress.findMalformed(unique);
    if (malformed.length > 0) {
      throw new RuleViolationError({
        name: "InviteUser",
        message: `Invalid email formats: ${malformed.join(", ")}`
      });
    }
    return new AdminOrganizationInvite(Object.freeze(unique));
  }
}
