import { TDbClient } from "@app/db";
import type { TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import type { TMembershipService, TPrivilegeService } from "@app/domains/platform/access-control/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TActorContextService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";

import { ProjectPrivilegeLookupStore } from "./data-access/project-privilege-lookup-store";
import { ProjectTemplateStore } from "./data-access/project-template-store";
import { TProjectManagementEeStores } from "./services/dependencies";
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
  projectsService: TProjectsService;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  actorContextService: TActorContextService<TActorContextBase>;
  membershipService: TMembershipService;
  privilegeService: TPrivilegeService;
  // Folder grants, for GET /projects/:projectId/permissions only.
  secretsPermissionService: TSecretsPermissionService;
  isCloud: boolean;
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
    projectsService,
    licenseService,
    kmsDataKeyService,
    kmsKeyService,
    actorContextService,
    membershipService,
    privilegeService,
    secretsPermissionService,
    isCloud
  }: TProjectManagementEeDeps) {
    const projectPrivilegeLookupStore = new ProjectPrivilegeLookupStore(poolStoreConnection(db));
    this.projectPrivilegeService = new ProjectPrivilegeService(
      projectPermissionService,
      projectsService,
      actorContextService,
      membershipService,
      privilegeService,
      projectPrivilegeLookupStore
    );
    this.projectPermissionsService = new ProjectPermissionsService(
      secretsPermissionService,
      projectPrivilegeLookupStore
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
      new TransactionRunner<TProjectManagementEeStores>(db, (trx, locks) => ({
        projectTemplateStore: new ProjectTemplateStore(singleStoreConnection(trx)),
        locks
      })),
      isCloud
    );
  }
}
