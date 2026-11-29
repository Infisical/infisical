import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import type { TMembershipService, TPrivilegeService } from "@app/domains/platform/access-control/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TActorContextService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import { ProjectPrivilegeLookupStore } from "./data-access/project-privilege-lookup-store";
import { ProjectTemplateStore } from "./data-access/project-template-store";
import { TProjectFolderGrantPermissions, TProjectTemplateStores } from "./services/dependencies";
import { ProjectEncryptionService, TProjectEncryptionService } from "./services/encryption/service";
import { FolderGrantPermissionsRegistration } from "./services/project-privileges/folder-grant-permissions-registration";
import { ProjectPrivilegeService, TProjectPrivilegeService } from "./services/project-privileges/service";
import { ProjectTemplateService, TProjectTemplateService } from "./services/project-templates/service";

export {
  InfisicalProjectTemplate,
  isInfisicalProjectTemplate,
  PROJECT_TEMPLATE_DEFAULT_ENVIRONMENTS
} from "./models/project-template";
export type { TProjectTemplateView } from "./models/project-template";
export type { TProjectEncryptionService, TProjectKmsKeyView } from "./services/encryption/service";
export type { TProjectTemplateForProject, TProjectTemplateService } from "./services/project-templates/service";
export type { TProjectFolderGrantPermissions } from "./services/dependencies";
export type { TPrivilegeView, TProjectPrivilegeService } from "./services/project-privileges/service";
export { registerIdentityProjectPrivilegeV2Router } from "./router/identity-project-privilege-v2-router";
export { registerUserProjectPrivilegeRouter } from "./router/user-project-privilege-router";
export { ProjectsEeAuditEvent, ProjectsEeTelemetryEvent } from "./router/audit";
export type { TProjectsEeAuditLog, TProjectsEeTelemetry } from "./router/audit";
export { registerDeprecatedProjectRoleRouter } from "./router/deprecated-project-role-router";
export { registerDeprecatedProjectRoleV2Router } from "./router/deprecated-project-role-v2-router";
export { registerProjectKmsRouter } from "./router/project-kms-router";
export { registerProjectRoleRouter } from "./router/project-role-router";
export { registerProjectTemplateRouter } from "./router/project-template-router";

export type TProjectsEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  actorContextService: TActorContextService;
  membershipService: TMembershipService;
  privilegeService: TPrivilegeService;
};

// Projects' paid features: project templates, the project's own encryption key, and additional privileges.
export class ProjectsEeModule {
  readonly projectEncryptionService: TProjectEncryptionService;

  readonly projectTemplateService: TProjectTemplateService;

  readonly projectPrivilegeService: TProjectPrivilegeService;

  private readonly folderGrantPermissions = new FolderGrantPermissionsRegistration();

  constructor({
    db,
    orgPermissionService,
    projectPermissionService,
    licenseService,
    kmsDataKeyService,
    kmsKeyService,
    actorContextService,
    membershipService,
    privilegeService
  }: TProjectsEeDeps) {
    this.projectPrivilegeService = new ProjectPrivilegeService(
      this.folderGrantPermissions,
      actorContextService,
      membershipService,
      privilegeService,
      new ProjectPrivilegeLookupStore(poolStoreConnection(db))
    );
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

  // Secrets, built after Projects, hands over its folder-grant-aware project permission here once.
  registerFolderGrantPermissions(permissions: TProjectFolderGrantPermissions): void {
    this.folderGrantPermissions.register(permissions);
  }

  // Refuses to start a server whose createDomains forgot the registration, rather than failing the first request.
  start(): void {
    if (!this.folderGrantPermissions.isRegistered()) {
      throw new Error(
        "Projects' folder grant permissions were never registered. Call registerFolderGrantPermissions in createDomains."
      );
    }
  }
}
