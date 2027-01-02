import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TProjectResourcePermissionService } from "@app/domains/platform/projects/ce/module";

import { CertManagerInstanceCountStore } from "./data-access/cert-manager-instance-count-store";
import { CertificateUsageStore } from "./data-access/certificate-usage-store";
import { ApplicationPermissionService, TApplicationPermissionService } from "./services/application-permission/service";
import { CertManagerService, TCertManagerService } from "./services/cert-manager/service";
import { certificateUsageCounters } from "./services/helpers/usage-counters";
import { CertManagerInstanceCountService, TCertManagerInstanceCountService } from "./services/instance-count/service";
import {
  PkiResourcePermissionService,
  TPkiResourcePermissionService
} from "./services/pki-resource-permission/service";

export * from "./models/cert-manager-connection-providers";
export * from "./models/certificate-fingerprint";
export * from "./models/certificate-serial-number";
export * from "./models/application-resource-roles";
export * from "./models/permissions/application-roles";
export * from "./models/pki-resource-roles";
export { PkiResourcePermissionService } from "./services/pki-resource-permission/service";
export type {
  TApplicationPermissionService,
  TGetApplicationPermissionInput
} from "./services/application-permission/service";
export type { TCertManagerService } from "./services/cert-manager/service";
export type { TCertificateOrgUnitCount, TOrgUnitCount, TPkiRootOrgUsage } from "./services/dependencies";
export type { TCertManagerInstanceCounts, TCertManagerInstanceCountService } from "./services/instance-count/service";
export type {
  TGetEditableResourceIdsInput,
  TGetPkiResourcePermissionInput,
  TPkiResourcePermissionService
} from "./services/pki-resource-permission/service";

export type TCertManagerDeps = {
  db: TDbClient;
  organizationsService: TOrganizationsService;
  projectResourcePermissionService: TProjectResourcePermissionService;
  actorGrantsService: TActorGrantsService;
};

export class CertManagerModule {
  readonly certManagerService: TCertManagerService;

  readonly applicationPermissionService: TApplicationPermissionService;

  readonly pkiResourcePermissionService: TPkiResourcePermissionService;

  readonly certManagerInstanceCountService: TCertManagerInstanceCountService;

  // These count the whole org tree, so report once at the root.
  readonly usageCounters: ReturnType<typeof certificateUsageCounters>;

  constructor({ db, organizationsService, projectResourcePermissionService, actorGrantsService }: TCertManagerDeps) {
    const certificateUsageStore = new CertificateUsageStore(poolStoreConnection(db));
    this.certManagerService = new CertManagerService(certificateUsageStore, organizationsService);
    this.applicationPermissionService = new ApplicationPermissionService(projectResourcePermissionService);
    this.pkiResourcePermissionService = new PkiResourcePermissionService(
      projectResourcePermissionService,
      actorGrantsService
    );
    this.certManagerInstanceCountService = new CertManagerInstanceCountService(
      new CertManagerInstanceCountStore(poolStoreConnection(db))
    );

    this.usageCounters = certificateUsageCounters(certificateUsageStore);
  }
}
