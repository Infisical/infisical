import { TDbClient } from "@app/db";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { OrganizationsModule } from "../module";

// For integration tests: Postgres, caches off, Access Control on the same DB and a fake License unless one is given.
export const buildOrganizationsModule = (
  db: TDbClient,
  { licenseService = new FakeLicenseService() }: { licenseService?: TLicenseService } = {}
) => new OrganizationsModule({ db, ...accessControlServices(db), licenseService, actorOrgCacheTtlSeconds: 0 });
