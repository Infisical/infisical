import { AccessScope } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";

import { TActorGrantsService, TActorGrantsTransaction } from "../services/actor-grants/service";
import { TRoleHolder, TGrantScope, TGrantStore } from "../services/dependencies";

// For other domains' tests: reads straight from the store, no cache.
export class FakeActorGrantsService implements TActorGrantsService {
  constructor(private readonly grantStore: TGrantStore) {}

  getActorGrants({ actor, scope }: { actor: TRoleHolder; scope: TGrantScope }, options?: TReadOptions) {
    return this.grantStore.findActorGrants(actor, scope, options);
  }

  getCachedProjectGrants({ actor, orgId, projectId }: { actor: TRoleHolder; orgId: string; projectId: string }) {
    return this.grantStore.findActorGrants(actor, { scope: AccessScope.Project, orgId, projectId });
  }

  getGrantsFingerprint({ actor, orgId, projectId }: { actor: TRoleHolder; orgId: string; projectId: string }) {
    return this.grantStore.findGrantsFingerprint(actor, { orgId, projectId });
  }

  getCachedGrantsFingerprint(input: { actor: TRoleHolder; orgId: string; projectId: string }) {
    return this.getGrantsFingerprint(input);
  }

  getProjectMemberGrants(scope: { orgId: string; projectId: string }) {
    return this.grantStore.findProjectMemberGrants(scope);
  }

  listFolderGrants(input: { actor: TRoleHolder; projectId: string }) {
    return this.grantStore.findFolderGrants(input);
  }

  listProjectFolderGrants(input: { projectId: string }) {
    return this.grantStore.findProjectFolderGrants(input);
  }

  listResourceMemberships(input: { actor: TRoleHolder; projectId: string; resourceType: string }) {
    return this.grantStore.findResourceMembershipsForActor(input);
  }

  listResourceMembershipsForActors(input: { actors: TRoleHolder[]; projectId: string; resourceTypes: string[] }) {
    return this.grantStore.findResourceMembershipsForActors(input);
  }

  // The store has no transactions, so a tx read is just a normal read.
  within(): TActorGrantsTransaction {
    return { listResourceMembershipsForActors: (input) => this.listResourceMembershipsForActors(input) };
  }
}
