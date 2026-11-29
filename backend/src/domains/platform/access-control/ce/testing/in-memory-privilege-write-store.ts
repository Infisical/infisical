import { AccessScope, RESOURCE_SCOPE } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

import { ActorRef } from "../models/actor-ref";
import { TMembershipScope } from "../models/membership";
import { TPrivilegeWriteStore } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

export class InMemoryPrivilegeWriteStore implements TPrivilegeWriteStore {
  // The approval grants a delete revoked, standing in for approval_request_grants.
  readonly revokedGrantIds: string[] = [];

  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async deleteForActorInScope({ scope, actor }: { scope: TMembershipScope; actor: ActorRef }): Promise<number> {
    if (actor.isGroup || scope.scope === RESOURCE_SCOPE) return 0;
    const deleted = [...this.grantStore.rows.privileges.values()].filter((privilege) => {
      const owned =
        actor.type === ActorType.USER ? privilege.actorUserId === actor.id : privilege.actorIdentityId === actor.id;
      if (!owned) return false;
      if (scope.scope === AccessScope.Project) return privilege.projectId === scope.projectId;
      return privilege.orgId === scope.orgId && !privilege.projectId;
    });
    deleted.forEach((privilege) => {
      this.grantStore.rows.privileges.delete(privilege.id);
      if (privilege.grantId) this.revokedGrantIds.push(privilege.grantId);
    });
    return deleted.length;
  }

  async deleteForActorsInProjects({
    projectIds,
    userIds,
    identityIds
  }: {
    projectIds: string[];
    userIds: string[];
    identityIds: string[];
  }): Promise<number> {
    const deleted = [...this.grantStore.rows.privileges.values()].filter(
      (privilege) =>
        Boolean(privilege.projectId && projectIds.includes(privilege.projectId)) &&
        ((privilege.actorUserId && userIds.includes(privilege.actorUserId)) ||
          (privilege.actorIdentityId && identityIds.includes(privilege.actorIdentityId)))
    );
    deleted.forEach((privilege) => {
      this.grantStore.rows.privileges.delete(privilege.id);
      if (privilege.grantId) this.revokedGrantIds.push(privilege.grantId);
    });
    return deleted.length;
  }
}
