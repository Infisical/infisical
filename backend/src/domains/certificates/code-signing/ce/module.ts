import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TProjectResourcePermissionService } from "@app/domains/platform/projects/ce/module";

import { CodeSigningInstanceCountStore } from "./data-access/code-signing-instance-count-store";
import { CodeSigningInstanceCountService, TCodeSigningInstanceCountService } from "./services/instance-count/service";
import { SignerPermissionService, TSignerPermissionService } from "./services/signer-permission/service";

export * from "./models/signer-resource-roles";
export * from "./models/permissions/signer-roles";
export type { TCodeSigningInstanceCounts, TCodeSigningInstanceCountService } from "./services/instance-count/service";
export type { TGetSignerPermissionInput, TSignerPermissionService } from "./services/signer-permission/service";

export type TCodeSigningDeps = {
  db: TDbClient;
  projectResourcePermissionService: TProjectResourcePermissionService;
};

export class CodeSigningModule {
  readonly signerPermissionService: TSignerPermissionService;

  readonly codeSigningInstanceCountService: TCodeSigningInstanceCountService;

  constructor({ db, projectResourcePermissionService }: TCodeSigningDeps) {
    this.signerPermissionService = new SignerPermissionService(projectResourcePermissionService);
    this.codeSigningInstanceCountService = new CodeSigningInstanceCountService(
      new CodeSigningInstanceCountStore(poolStoreConnection(db))
    );
  }
}
