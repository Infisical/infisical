import { AccessScope } from "@app/db/schemas";
import type { TPrincipalActor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";

import { TActorGrantsService, TActorGrantsTransaction } from "../services/actor-grants/service";
import { TGrantScope, TGrantStore } from "../services/dependencies";

// For other domains' tests: reads straight from the store, no cache.
export class FakeActorGrantsService implements TActorGrantsService {
  constructor(private readonly grantStore: TGrantStore) {}

  getActorGrants({ actor, scope }: { actor: TPrincipalActor; scope: TGrantScope }, options?: TReadOptions) {
    return this.grantStore.findActorGrants(actor, scope, options);
  }

  getCachedProjectGrants({ actor, orgId, projectId }: { actor: TPrincipalActor; orgId: string; projectId: string }) {
    return this.grantStore.findActorGrants(actor, { scope: AccessScope.Project, orgId, projectId });
  }

  getGrantsFingerprint({ actor, orgId, projectId }: { actor: TPrincipalActor; orgId: string; projectId: string }) {
    return this.grantStore.findGrantsFingerprint(actor, { orgId, projectId });
  }

  getCachedGrantsFingerprint(input: { actor: TPrincipalActor; orgId: string; projectId: string }) {
    return this.getGrantsFingerprint(input);
  }

  getProjectMemberGrants(scope: { orgId: string; projectId: string }) {
    return this.grantStore.findProjectMemberGrants(scope);
  }

  listFolderGrants(input: { actor: TPrincipalActor; projectId: string }) {
    return this.grantStore.findFolderGrants(input);
  }

  listProjectFolderGrants(input: { projectId: string }) {
    return this.grantStore.findProjectFolderGrants(input);
  }

  listResourceMemberships(
    input: { actor: TPrincipalActor; projectId: string; resourceTypes: string[] },
    options?: TReadOptions
  ) {
    return this.grantStore.findResourceMembershipsForActor(input, options);
  }

  listResourceMembershipsForActors(input: { actors: TPrincipalActor[]; projectId: string; resourceTypes: string[] }) {
    return this.grantStore.findResourceMembershipsForActors(input);
  }

  // The store has no transactions, so a tx read is just a normal read.
  within(): TActorGrantsTransaction {
    return { listResourceMembershipsForActors: (input) => this.listResourceMembershipsForActors(input) };
  }
}
