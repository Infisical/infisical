import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import { ProjectTemplateStore } from "./data-access/project-template-store";
import { TProjectTemplateStores } from "./services/dependencies";
import { ProjectEncryptionService, TProjectEncryptionService } from "./services/encryption/service";
import { ProjectTemplateService, TProjectTemplateService } from "./services/project-templates/service";

export {
  InfisicalProjectTemplate,
  isInfisicalProjectTemplate,
  PROJECT_TEMPLATE_DEFAULT_ENVIRONMENTS
} from "./models/project-template";
export type { TProjectTemplateView } from "./models/project-template";
export type { TProjectEncryptionService, TProjectKmsKeyView } from "./services/encryption/service";
export type { TProjectTemplateForProject, TProjectTemplateService } from "./services/project-templates/service";
export { ProjectsEeAuditEvent, ProjectsEeTelemetryEvent } from "./router/audit";
export type { TProjectsEeAuditLog, TProjectsEeTelemetry } from "./router/audit";
export { registerProjectKmsRouter } from "./router/project-kms-router";
export { registerProjectTemplateRouter } from "./router/project-template-router";

export type TProjectsEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
};

// Projects' paid features: project templates and the project's own encryption key.
export class ProjectsEeModule {
  readonly projectEncryptionService: TProjectEncryptionService;

  readonly projectTemplateService: TProjectTemplateService;

  constructor({
    db,
    orgPermissionService,
    projectPermissionService,
    licenseService,
    kmsDataKeyService,
    kmsKeyService
  }: TProjectsEeDeps) {
    this.projectEncryptionService = new ProjectEncryptionService(
      projectPermissionService,
      licenseService,
      kmsDataKeyService,
      kmsKeyService
    );
    this.projectTemplateService = new ProjectTemplateService(
      orgPermissionService,
      licenseService,
      new ProjectTemplateStore(poolStoreConnection(db)),
      new TransactionRunner<TProjectTemplateStores>(db, (trx, locks) => ({
        projectTemplateStore: new ProjectTemplateStore(singleStoreConnection(trx)),
        locks
      }))
    );
  }
}
