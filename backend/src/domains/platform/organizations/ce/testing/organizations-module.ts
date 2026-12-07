import { TDbClient } from "@app/db";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { OrganizationsModule } from "../module";

// For integration tests: real Postgres, caches off, fake License and event emitter unless given.
export const buildOrganizationsModule = (
  db: TDbClient,
  {
    licenseService = new FakeLicenseService(),
    eventEmitterService = new FakeEventEmitterService()
  }: {
    licenseService?: TLicenseService;
    eventEmitterService?: TEventEmitterService;
  } = {}
) => {
  return new OrganizationsModule({
    db,
    ...accessControlServices(db, eventEmitterService),
    licenseService,
    eventEmitterService,
    defaultUserTokenExpiration: "90d",
    actorOrgCacheTtlSeconds: 0
  });
};
