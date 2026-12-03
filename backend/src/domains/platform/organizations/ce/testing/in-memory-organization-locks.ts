import { TOrganizationLocks } from "../services/dependencies";

// The in-memory runner has no try-lock, so a key is free unless a test marks it as held by another open transaction.
// The race itself is tested on Postgres.
export class InMemoryOrganizationLocks implements TOrganizationLocks {
  readonly heldElsewhere = new Set<string>();

  holdOrganizationCreation(userId: string): void {
    this.heldElsewhere.add(userId);
  }

  async tryLockOrganizationCreation(userId: string): Promise<boolean> {
    return !this.heldElsewhere.has(userId);
  }

  readonly inviteSeatLocks: string[] = [];

  async lockInviteSeats(orgId: string): Promise<void> {
    this.inviteSeatLocks.push(orgId);
  }
}
