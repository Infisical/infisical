import { RuleViolationError } from "@app/domains/lib/errors";
import { isDisposableEmail, isValidEmailDomain } from "@app/lib/validator";

// An address as it is stored: trimmed and lowercased, with a domain and a user part.
export class EmailAddress {
  private constructor(private readonly address: string) {}

  // How every email and username is compared and stored. Doesn't check it is an address.
  static normalize(raw: string): string {
    return raw.toLowerCase().trim();
  }

  static parse(raw: string): EmailAddress {
    const address = EmailAddress.normalize(raw);
    const problem = EmailAddress.findProblem(address);
    if (problem) throw new RuleViolationError({ message: problem });
    return new EmailAddress(address);
  }

  // The addresses parse would refuse, as given, for a caller that names them all in one refusal.
  static findMalformed(emails: readonly string[]): string[] {
    return emails.filter((email) => EmailAddress.findProblem(EmailAddress.normalize(email)) !== null);
  }

  private static findProblem(address: string): string | null {
    const domain = address.slice(address.indexOf("@") + 1);
    if (!domain) return "Missing email domain";
    if (!isValidEmailDomain(domain)) return "Invalid email domain";
    if (!address.slice(0, address.indexOf("@"))) return "Missing user identifier in email";
    return null;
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
