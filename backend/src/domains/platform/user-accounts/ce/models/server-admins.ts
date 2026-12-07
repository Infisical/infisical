import { RuleViolationError } from "@app/domains/lib/errors";

// The instance's server admins, by user id. An instance must keep one, or nobody can manage it again.
export class ServerAdmins {
  private constructor(private readonly userIds: readonly string[]) {}

  static of(userIds: string[]): ServerAdmins {
    return new ServerAdmins(Object.freeze([...userIds]));
  }

  isOnly(userId: string): boolean {
    return this.userIds.length === 1 && this.userIds[0] === userId;
  }

  // The server admin console's single delete.
  assertCanDeleteUser(userId: string): void {
    if (this.isOnly(userId)) {
      throw new RuleViolationError({
        message: "Cannot delete the only server admin on this instance. Add another server admin to delete this user."
      });
    }
  }

  // The server admin console's bulk delete, which also refuses when the instance has no user server admin at all.
  assertCanDeleteUsers(userIds: string[]): void {
    const deleted = new Set(userIds);
    if (this.userIds.every((userId) => deleted.has(userId))) {
      throw new RuleViolationError({
        message: "Instance must have at least one server admin. Add another server admin to delete these users."
      });
    }
  }
}
