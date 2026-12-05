import { TDbClient } from "@app/db";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { OrganizationsModule } from "../module";
import { TOrgAuthMethodDirectory } from "../services/dependencies";

// For integration tests: real Postgres, caches off, fake License and event emitter unless given, and no org with an
// active SSO config unless a directory is given.
export const buildOrganizationsModule = (
  db: TDbClient,
  {
    licenseService = new FakeLicenseService(),
    eventEmitterService = new FakeEventEmitterService(),
    orgAuthMethodDirectory = { findOrgAuthMethods: async () => new Map<string, string>() }
  }: {
    licenseService?: TLicenseService;
    eventEmitterService?: TEventEmitterService;
    orgAuthMethodDirectory?: TOrgAuthMethodDirectory;
  } = {}
) => {
  const organizations = new OrganizationsModule({
    db,
    ...accessControlServices(db, eventEmitterService),
    licenseService,
    eventEmitterService,
    defaultUserTokenExpiration: "90d",
    actorOrgCacheTtlSeconds: 0
  });
  organizations.register({ orgAuthMethodDirectory });
  return organizations;
};
