import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";

// Whether a caller administers the instance: a user flagged as server admin, or a machine identity the instance
// config lists as an admin identity. Both facts are already on the principal the request was built with.
export class InstanceAdminAccess {
  private constructor(private readonly held: boolean) {}

  // No principal is an anonymous caller.
  static of(principal: TPrincipal | undefined): InstanceAdminAccess {
    if (principal?.type === ActorType.USER) return new InstanceAdminAccess(principal.isSuperAdmin);
    if (principal?.type === ActorType.IDENTITY) return new InstanceAdminAccess(principal.isInstanceAdmin);
    return new InstanceAdminAccess(false);
  }

  get isHeld(): boolean {
    return this.held;
  }

  assertHeld(): void {
    if (!this.held) throw new PermissionDeniedError({ message: "Requires elevated super admin privileges" });
  }

  // Only an instance admin may change an instance admin identity, its auth methods or its credentials.
  assertMayModifyIdentity(isInstanceAdminIdentity: boolean): void {
    if (!this.held && isInstanceAdminIdentity) {
      throw new PermissionDeniedError({
        message:
          "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges"
      });
    }
  }
}
