import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TProjectResourcePermissionService } from "@app/domains/platform/projects/ce/module";

import { CertificateUsageStore } from "./data-access/certificate-usage-store";
import { ApplicationPermissionService, TApplicationPermissionService } from "./services/application-permission/service";
import { CertManagerService, TCertManagerService } from "./services/cert-manager/service";
import { certificateUsageCounters } from "./services/helpers/usage-counters";

export * from "./models/cert-manager-connection-providers";
export * from "./models/certificate-fingerprint";
export * from "./models/certificate-serial-number";
export * from "./models/application-resource-roles";
export * from "./models/permissions/application-roles";
export type {
  TApplicationPermissionService,
  TGetApplicationPermissionInput
} from "./services/application-permission/service";
export type { TCertManagerService } from "./services/cert-manager/service";
export type { TCertificateOrgUnitCount, TOrgUnitCount, TPkiRootOrgUsage } from "./services/dependencies";

export type TCertManagerDeps = {
  db: TDbClient;
  organizationsService: TOrganizationsService;
  projectResourcePermissionService: TProjectResourcePermissionService;
};

export class CertManagerModule {
  readonly certManagerService: TCertManagerService;

  readonly applicationPermissionService: TApplicationPermissionService;

  // These count the whole org tree, so report once at the root.
  readonly usageCounters: ReturnType<typeof certificateUsageCounters>;

  constructor({ db, organizationsService, projectResourcePermissionService }: TCertManagerDeps) {
    const certificateUsageStore = new CertificateUsageStore(poolStoreConnection(db));
    this.certManagerService = new CertManagerService(certificateUsageStore, organizationsService);
    this.applicationPermissionService = new ApplicationPermissionService(projectResourcePermissionService);

    this.usageCounters = certificateUsageCounters(certificateUsageStore);
  }
}
