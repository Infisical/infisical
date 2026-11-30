import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import type { Membership } from "@app/domains/platform/access-control/ce/module";
import type { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TProjectPrivilegeLookupStore } from "../dependencies";

export type TProjectPermissionsView = {
  permissions: unknown[];
  memberships: { id: string; actorUserId: string | null; actorGroupId: string | null; roles: { role: string }[] }[];
  assumedPrivilegeDetails?: { actorId: string; actorType: string; actorName: string; actorEmail?: string };
};

export type TProjectPermissionsService = {
  // The actor's own permission in the project, folder grants included, for the frontend to decide what to show.
  getMyPermissions(input: { actor: TActorContext; projectId: string }): Promise<TProjectPermissionsView>;
};

// Expired temporary roles are left out.
const membershipRows = (memberships: Membership[]) =>
  memberships.map((membership) => ({
    id: membership.id,
    actorUserId: membership.actor.type === ActorType.USER ? membership.actor.id : null,
    actorGroupId: membership.viaGroupId,
    roles: membership.activeRoles().map((role) => ({ role: role.role }))
  }));

// The only place in Project Management that reads folder grants: the frontend renders Secret Manager screens from this
// permission. Member, role and privilege checks use Projects Core's permission.
export class ProjectPermissionsService implements TProjectPermissionsService {
  constructor(
    private readonly secretsPermissionService: Pick<TSecretsPermissionService, "getProjectPermissionWithFolderGrants">,
    private readonly lookupStore: Pick<TProjectPrivilegeLookupStore, "findUser" | "findIdentity">
  ) {}

  async getMyPermissions({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    return {
      permissions: permission.pack(),
      memberships: membershipRows(permission.memberships),
      assumedPrivilegeDetails: await this.assumedPrivilegeDetails(actor, projectId)
    };
  }

  private async assumedPrivilegeDetails(actor: TActorContext, projectId: string) {
    const { principal } = actor;
    const assumed =
      principal.type === ActorType.USER || principal.type === ActorType.IDENTITY ? principal.assumed : undefined;
    if (!assumed || assumed.projectId !== projectId) return undefined;

    if (assumed.actorType === ActorType.IDENTITY) {
      const identity = await this.lookupStore.findIdentity(assumed.actorId);
      if (!identity) throw new EntityNotFoundError({ message: `Identity with ID ${assumed.actorId} not found` });
      return { actorId: assumed.actorId, actorType: assumed.actorType, actorName: identity.name, actorEmail: "" };
    }
    const user = await this.lookupStore.findUser(assumed.actorId);
    if (!user) throw new EntityNotFoundError({ message: `User with ID ${assumed.actorId} not found` });
    return {
      actorId: assumed.actorId,
      actorType: assumed.actorType,
      actorName: `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim(),
      actorEmail: user.email || ""
    };
  }
}
