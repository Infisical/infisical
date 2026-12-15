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
import { ProjectTemplateLinkStore } from "./data-access/project-template-link-store";
import { ProjectTemplateMemberLookupStore } from "./data-access/project-template-member-lookup-store";
import { ProjectTemplateStore } from "./data-access/project-template-store";
import { ProjectTemplateV2Store } from "./data-access/project-template-v2-store";
import { TProjectManagementEeStores } from "./services/dependencies";
import { ProjectEncryptionService, TProjectEncryptionService } from "./services/encryption/service";
import { ProjectPermissionsService, TProjectPermissionsService } from "./services/project-permissions/service";
import { ProjectPrivilegeService, TProjectPrivilegeService } from "./services/project-privileges/service";
import { ProjectTemplateV2Service, TProjectTemplateV2Service } from "./services/project-templates-v2/service";
import { ProjectTemplateService, TProjectTemplateService } from "./services/project-templates/service";

export { InfisicalProjectTemplate } from "./models/project-template";
export type { TProjectTemplateForProject, TProjectTemplateService } from "./services/project-templates/service";
export type { TProjectTemplateV2Service } from "./services/project-templates-v2/service";
export type { TProjectPrivilegeService } from "./services/project-privileges/service";
export { registerProjectPermissionsRouter } from "./router/project-permissions-router";
export { registerIdentityProjectPrivilegeV2Router } from "./router/identity-project-privilege-v2-router";
export { registerUserProjectPrivilegeRouter } from "./router/user-project-privilege-router";
export { registerDeprecatedProjectRoleRouter } from "./router/deprecated-project-role-router";
export { registerProjectKmsRouter } from "./router/project-kms-router";
export { registerDeprecatedProjectRoleV2Router, registerProjectRoleRouter } from "./router/project-role-router";
export { registerProjectTemplateRouter } from "./router/project-template-router";
export { registerProjectTemplateV2Router } from "./router/project-template-v2-router";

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

export class ProjectManagementEeModule {
  readonly projectEncryptionService: TProjectEncryptionService;

  readonly projectTemplateService: TProjectTemplateService;

  readonly projectTemplateV2Service: TProjectTemplateV2Service;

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
      projectPrivilegeLookupStore,
      secretsPermissionService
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
    const projectTemplateStore = new ProjectTemplateStore(poolStoreConnection(db));
    const transactionRunner = new TransactionRunner<TProjectManagementEeStores>(db, (trx, locks) => ({
      projectTemplateStore: new ProjectTemplateStore(singleStoreConnection(trx)),
      projectTemplateV2Store: new ProjectTemplateV2Store(singleStoreConnection(trx)),
      projectTemplateLinkStore: new ProjectTemplateLinkStore(singleStoreConnection(trx)),
      locks
    }));
    this.projectTemplateService = new ProjectTemplateService(
      orgPermissionService,
      licenseService,
      projectTemplateStore,
      transactionRunner,
      isCloud
    );
    this.projectTemplateV2Service = new ProjectTemplateV2Service(
      orgPermissionService,
      licenseService,
      projectsService,
      projectTemplateStore,
      new ProjectTemplateV2Store(poolStoreConnection(db)),
      new ProjectTemplateLinkStore(poolStoreConnection(db)),
      new ProjectTemplateMemberLookupStore(poolStoreConnection(db)),
      transactionRunner,
      isCloud
    );
  }
}
