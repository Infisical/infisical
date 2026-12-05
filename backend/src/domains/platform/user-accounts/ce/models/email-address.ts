import { RuleViolationError } from "@app/domains/lib/errors";
import { isDisposableEmail, isValidEmailDomain, sanitizeEmail } from "@app/lib/validator";

// An address as it is stored: trimmed and lowercased, with a domain and a user part.
export class EmailAddress {
  private constructor(private readonly address: string) {}

  static parse(raw: string): EmailAddress {
    const address = sanitizeEmail(raw);
    const domain = address.slice(address.indexOf("@") + 1);
    if (!domain) throw new RuleViolationError({ message: "Missing email domain" });
    if (!isValidEmailDomain(domain)) throw new RuleViolationError({ message: "Invalid email domain" });
    if (!address.slice(0, address.indexOf("@"))) {
      throw new RuleViolationError({ message: "Missing user identifier in email" });
    }
    return new EmailAddress(address);
  }

  get value(): string {
    return this.address;
  }

  assertNotDisposable(name: string): void {
    if (isDisposableEmail(this.address)) {
      throw new RuleViolationError({
        message: `Email address '${this.address}' is from a disposable email provider. Use a different email address.`,
        name
      });
    }
  }
}
