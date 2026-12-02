import { TDbClient } from "@app/db";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type {
  TSecretsEnvironmentService,
  TSecretsPermissionService
} from "@app/domains/secrets-manager/secrets/ce/module";

import { ProjectProductPolicy } from "./models/project-product-policies";
import { TProjectManagementStores } from "./services/dependencies";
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
export { ProjectProductPolicy } from "./models/project-product-policies";
export const PROJECT_PRODUCT_POLICIES = ProjectProductPolicy.byType;
export const projectProductPolicy = (projectType: string | null | undefined) =>
  ProjectProductPolicy.forType(projectType);
export type { TProjectProductPolicy } from "./models/project-product-policies";
export { registerOrgAdminProjectRouter } from "./router/org-admin-project-router";
export { deletedBySchema, projectWithEnv, registerProjectRouter } from "./router/project-router";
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
};

// The project admin plane: what only routes, workers and legacy orchestrators call, never a product. Built after the
// products, so it may depend on them; products depend on Projects Core only.
export class ProjectManagementModule {
  readonly projectManagementService: TProjectManagementService;

  readonly projectMembershipService: TProjectMembershipService;

  readonly projectRoleService: TProjectRoleService;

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
    secretsPermissionService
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
      licenseService
    );
    this.projectRoleService = new ProjectRoleService(
      projectPermissionService,
      licenseService,
      roleService,
      projectsService
    );
  }
}
