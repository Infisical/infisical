import { RuleViolationError } from "@app/domains/lib/errors";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";

const isMalformed = (email: string) => {
  try {
    validateEmail(email);
    return false;
  } catch {
    return true;
  }
};

// The people an instance admin names as the admins of an organization they create. Each address is invited once,
// however it was typed.
export class AdminOrganizationInvite {
  private constructor(readonly emails: readonly string[]) {}

  static create(emails: string[]): AdminOrganizationInvite {
    const unique = [...new Set(emails.map((email) => sanitizeEmail(email)))];
    if (isDisposableEmail(unique)) {
      throw new RuleViolationError({ name: "InviteUser", message: "Disposable emails are not allowed" });
    }
    const malformed = unique.filter(isMalformed);
    if (malformed.length > 0) {
      throw new RuleViolationError({
        name: "InviteUser",
        message: `Invalid email formats: ${malformed.join(", ")}`
      });
    }
    return new AdminOrganizationInvite(Object.freeze(unique));
  }
}
