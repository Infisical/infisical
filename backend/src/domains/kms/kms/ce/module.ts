import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import { KmsInstanceCountStore } from "./data-access/kms-instance-count-store";
import { KmsInstanceCountService, TKmsInstanceCountService } from "./services/instance-count/service";
import { KmsPermissionService, TKmsPermissionService } from "./services/kms-permission/service";

export * from "./models/kms-connection-providers";
export * from "./models/permissions/kms-project-roles";
export type { TKmsInstanceCounts, TKmsInstanceCountService } from "./services/instance-count/service";
export type { TGetKmsPermissionInput, TKmsPermissionService } from "./services/kms-permission/service";

export type TKmsDeps = {
  db: TDbClient;
  projectPermissionService: TProjectPermissionService;
};

export class KmsModule {
  readonly kmsPermissionService: TKmsPermissionService;

  readonly kmsInstanceCountService: TKmsInstanceCountService;

  constructor({ db, projectPermissionService }: TKmsDeps) {
    this.kmsPermissionService = new KmsPermissionService(projectPermissionService);
    this.kmsInstanceCountService = new KmsInstanceCountService(new KmsInstanceCountStore(poolStoreConnection(db)));
  }
}
