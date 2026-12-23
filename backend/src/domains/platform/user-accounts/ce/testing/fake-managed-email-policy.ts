import { TManagedEmailPolicy } from "../services/dependencies";

// Users in `reasons` have their address managed elsewhere, for the given reason.
export class FakeManagedEmailPolicy implements TManagedEmailPolicy {
  readonly reasons = new Map<string, string>();

  async findManagedEmailReason({ userId }: { userId: string; username: string }): Promise<string | null> {
    return this.reasons.get(userId) ?? null;
  }
}
