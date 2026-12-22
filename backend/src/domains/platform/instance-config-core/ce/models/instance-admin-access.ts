import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";

// An instance admin is a server admin user or a machine identity the instance config lists as admin. Both are
// already on the request's principal.
export class InstanceAdminAccess {
  private constructor(private readonly held: boolean) {}

  // No principal means nobody is signed in.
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
