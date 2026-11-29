import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

import { TProjectRoles } from "../models/standard-project-roles";
import { ProjectsModule } from "../module";

// Postgres-backed, caches off, standard roles unless a test passes others, events recorded unless a real emitter is given.
export const buildProjectsModule = (
  db: TDbClient,
  {
    projectRoles = [],
    eventEmitterService = new FakeEventEmitterService()
  }: { projectRoles?: TProjectRoles[]; eventEmitterService?: TEventEmitterService } = {}
) => {
  const accessControl = accessControlServices(db, eventEmitterService);
  const organizations = buildOrganizationsModule(db);
  return new ProjectsModule({
    db,
    keyStore: new InMemoryKeyStore(),
    ...accessControl,
    eventEmitterService,
    orgPermissionService: organizations.orgPermissionService,
    licenseService: new FakeLicenseService(),
    projectRoles,
    cacheMarkerTtlSeconds: 0
  });
};
