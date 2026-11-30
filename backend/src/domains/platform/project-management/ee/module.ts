import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import type { TMembershipService, TPrivilegeService } from "@app/domains/platform/access-control/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TActorContextService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import type { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";

import { ProjectPrivilegeLookupStore } from "./data-access/project-privilege-lookup-store";
import { ProjectTemplateStore } from "./data-access/project-template-store";
import { TProjectTemplateStores } from "./services/dependencies";
import { ProjectEncryptionService, TProjectEncryptionService } from "./services/encryption/service";
import { ProjectPermissionsService, TProjectPermissionsService } from "./services/project-permissions/service";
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
export type { TPrivilegeView, TProjectPrivilegeService } from "./services/project-privileges/service";
export type { TProjectPermissionsService } from "./services/project-permissions/service";
export { registerProjectPermissionsRouter } from "./router/project-permissions-router";
export { registerIdentityProjectPrivilegeV2Router } from "./router/identity-project-privilege-v2-router";
export { registerUserProjectPrivilegeRouter } from "./router/user-project-privilege-router";
export { ProjectsEeAuditEvent, ProjectsEeTelemetryEvent } from "./router/audit";
export type { TProjectsEeAuditLog, TProjectsEeTelemetry } from "./router/audit";
export { registerDeprecatedProjectRoleRouter } from "./router/deprecated-project-role-router";
export { registerDeprecatedProjectRoleV2Router } from "./router/deprecated-project-role-v2-router";
export { registerProjectKmsRouter } from "./router/project-kms-router";
export { registerProjectRoleRouter } from "./router/project-role-router";
export { registerProjectTemplateRouter } from "./router/project-template-router";

export type TProjectManagementEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  actorContextService: TActorContextService;
  membershipService: TMembershipService;
  privilegeService: TPrivilegeService;
  // Folder grants, for GET /projects/:projectId/permissions only.
  secretsPermissionService: Pick<TSecretsPermissionService, "getProjectPermissionWithFolderGrants">;
};

// Project Management's paid features: project templates, the project's own encryption key, and additional
// privileges.
export class ProjectManagementEeModule {
  readonly projectEncryptionService: TProjectEncryptionService;

  readonly projectTemplateService: TProjectTemplateService;

  readonly projectPrivilegeService: TProjectPrivilegeService;

  readonly projectPermissionsService: TProjectPermissionsService;

  constructor({
    db,
    orgPermissionService,
    projectPermissionService,
    licenseService,
    kmsDataKeyService,
    kmsKeyService,
    actorContextService,
    membershipService,
    privilegeService,
    secretsPermissionService
  }: TProjectManagementEeDeps) {
    const lookupStore = new ProjectPrivilegeLookupStore(poolStoreConnection(db));
    this.projectPrivilegeService = new ProjectPrivilegeService(
      projectPermissionService,
      actorContextService,
      membershipService,
      privilegeService,
      lookupStore
    );
    this.projectPermissionsService = new ProjectPermissionsService(secretsPermissionService, lookupStore);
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
