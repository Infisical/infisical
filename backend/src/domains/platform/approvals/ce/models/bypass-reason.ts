import { RuleViolationError } from "@app/domains/lib/errors";

const MIN_LENGTH = 10;

export class BypassReason {
  private constructor(readonly value: string) {}

  static parse(raw: string): BypassReason {
    const trimmed = raw.trim();
    if (trimmed.length < MIN_LENGTH) {
      throw new RuleViolationError({
        message: "A bypass reason of at least 10 characters is required to bypass approvals"
      });
    }
    return new BypassReason(trimmed);
  }

  toString(): string {
    return this.value;
  }
}
