import { TDbClient } from "@app/db";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TManagedResourceGuard } from "@app/domains/lib/managed-resources";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import type { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import type { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type {
  TSecretsEnvironmentService,
  TSecretsPermissionService
} from "@app/domains/secrets-manager/secrets/ce/module";

import { FolderAccessRosterCache } from "./data-access/folder-access-roster-cache";
import { ProjectProductPolicy } from "./models/project-product-policies";
import { TProjectManagementStores } from "./services/dependencies";
import { ProjectIdentityListing } from "./services/identity-project-memberships/listing";
import {
  IdentityProjectMembershipService,
  TIdentityProjectMembershipService
} from "./services/identity-project-memberships/service";
import { ProjectMembershipService, TProjectMembershipService } from "./services/project-membership/service";
import { ProjectRoleService, TProjectRoleService } from "./services/project-roles/service";
import { ProjectManagementService, TProjectManagementService } from "./services/projects/service";

export { ProjectDeletedEventV1 } from "./services/helpers/project-events";
export { ProjectMemberKind, ProjectMemberRules } from "./models/project-member-rules";
export type {
  TCreateProjectInput,
  TDeletedProject,
  TInitialProjectMember,
  TProjectDetails,
  TProjectFilter,
  TProjectListing,
  TProjectManagementService,
  TProjectManagementTransaction,
  TProjectSearchResult,
  TProjectTemplateRole
} from "./services/projects/service";
export type {
  TAuthorizeProjectMemberAddInput,
  TAuthorizeProjectMemberRemovalInput,
  TAuthorizeProjectMemberUpdateInput,
  TGrantAdminAccessResult,
  TProjectMemberAddition,
  TProjectMemberChange,
  TProjectMemberRemoval,
  TProjectMembershipService,
  TProjectMembershipTransaction
} from "./services/project-membership/service";
export type {
  TCreateProjectRoleInput,
  TProjectRoleRule,
  TProjectRoleService,
  TProjectRoleView,
  TUpdateProjectRoleInput
} from "./services/project-roles/service";
export type { TProjectAccessNotifier } from "./services/dependencies";
export type { TProjectIdentityMember } from "./services/identity-project-memberships/listing";
export { ProjectIdentityOrderBy } from "./services/identity-project-memberships/service";
export type { TIdentityProjectMembershipService } from "./services/identity-project-memberships/service";
export { registerProjectIdentityMembershipRouter } from "./router/project-identity-membership-router";
export { ProjectProductPolicy } from "./models/project-product-policies";
export const getPredefinedProjectRoles = ({ projectId, projectType }: { projectId: string; projectType: string }) =>
  ProjectProductPolicy.forType(projectType).builtInRoles(projectId);
export { registerOrgAdminProjectRouter } from "./router/org-admin-project-router";
export { projectWithEnv, registerProjectRouter } from "./router/project-router";
export type { TProjectRouterDeps } from "./router/project-router";
export type { TProjectsRouterDeps } from "./router/types";

export type TProjectManagementDeps = {
  db: TDbClient;
  projectsService: TProjectsService;
  projectPermissionService: TProjectPermissionService;
  orgPermissionService: TOrgPermissionService;
  membershipService: TMembershipService;
  roleService: TRoleService;
  eventEmitterService: TEventEmitterService;
  licenseService: TLicenseService;
  organizationsService: TOrganizationsService;
  secretsEnvironmentService: TSecretsEnvironmentService;
  secretsPermissionService: TSecretsPermissionService;
  keyStore: Pick<TDomainKeyStore, "incrementSeededWithExpiry">;
  identityService: TIdentityService;
  usageMeteringService: TUsageMeteringService;
  managedResourceGuard?: TManagedResourceGuard;
};

// Only routes, workers and legacy orchestrators call this. It's built after the products, so it can depend on them.
export class ProjectManagementModule {
  readonly projectManagementService: TProjectManagementService;

  readonly projectMembershipService: TProjectMembershipService;

  readonly projectRoleService: TProjectRoleService;

  readonly identityProjectMembershipService: TIdentityProjectMembershipService;

  constructor({
    db,
    projectsService,
    projectPermissionService,
    orgPermissionService,
    membershipService,
    roleService,
    eventEmitterService,
    licenseService,
    organizationsService,
    secretsEnvironmentService,
    secretsPermissionService,
    keyStore,
    identityService,
    usageMeteringService,
    managedResourceGuard
  }: TProjectManagementDeps) {
    const transactionRunner = new TransactionRunner<TProjectManagementStores>(db, (_trx, locks) => ({ locks }));
    this.projectManagementService = new ProjectManagementService(
      projectPermissionService,
      orgPermissionService,
      projectsService,
      membershipService,
      eventEmitterService,
      organizationsService,
      roleService,
      secretsEnvironmentService,
      secretsPermissionService
    );
    this.projectMembershipService = new ProjectMembershipService(
      orgPermissionService,
      membershipService,
      projectsService,
      transactionRunner,
      projectPermissionService,
      licenseService,
      secretsPermissionService,
      managedResourceGuard
    );
    this.projectRoleService = new ProjectRoleService(
      projectPermissionService,
      licenseService,
      roleService,
      projectsService,
      managedResourceGuard
    );
    this.identityProjectMembershipService = new IdentityProjectMembershipService(
      this.projectMembershipService,
      membershipService,
      identityService,
      projectsService,
      orgPermissionService,
      secretsPermissionService,
      projectPermissionService,
      usageMeteringService,
      new FolderAccessRosterCache(keyStore),
      transactionRunner,
      new ProjectIdentityListing({ identityService, membershipService, projectsService })
    );
  }
}
