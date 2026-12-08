import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";

import { IdentityListingStore } from "../data-access/identity-listing-store";
import { IdentityDirectory } from "../services/helpers/identity-directory";
import { IdentityService, TIdentityServiceDeps } from "../services/identities/service";

// IdentityService's reads over real Postgres, with Access Control, Projects and Organizations as they run. Reads only:
// the deps its writes need are left out, so calling a write fails.
export const buildIdentityReads = (db: TDbClient) => {
  const { membershipService } = accessControlServices(db);
  const listingStore = new IdentityListingStore(poolStoreConnection(db, () => db));
  const identityDirectory = new IdentityDirectory({ listingStore, membershipService });
  const { projectsService } = buildProjectsModule(db);
  const deps: Partial<TIdentityServiceDeps> = {
    listingStore,
    identityDirectory,
    membershipService,
    projectsService,
    organizationsService: buildOrganizationsModule(db).organizationsService
  };
  const identityService = new IdentityService(deps as TIdentityServiceDeps);
  return { listingStore, identityDirectory, identityService };
};
