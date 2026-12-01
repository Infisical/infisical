import { TDbClient } from "@app/db";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrgDetailsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type {
  TSecretsEnvironmentService,
  TSecretsPermissionService
} from "@app/domains/secrets-manager/secrets/ce/module";

import { ProjectProductPolicy } from "./models/project-product-policies";
import { TProjectManagementStores } from "./services/dependencies";
import { ProjectLifecycleService, TProjectLifecycleService } from "./services/project-lifecycle/service";
import { ProjectMembershipService, TProjectMembershipService } from "./services/project-membership/service";
import { ProjectReadsService, TProjectReadsService } from "./services/project-reads/service";
import { ProjectRoleService, TProjectRoleService } from "./services/project-roles/service";

export { ProjectDeletedEventV1 } from "./services/helpers/project-events";
export { ProjectMemberKind, ProjectMemberRules } from "./models/project-member-rules";
export type {
  TCreateProjectInput,
  TDeletedProject,
  TInitialProjectMember,
  TProjectLifecycleService,
  TProjectLifecycleTransaction,
  TProjectTemplateRole
} from "./services/project-lifecycle/service";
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
export { ProjectsAuditEvent } from "./router/audit";
export type { TProjectsAuditLog } from "./router/audit";
export { deletedBySchema, registerDeletedProjectRouter } from "./router/deleted-project-router";
export { registerOrgAdminProjectRouter } from "./router/org-admin-project-router";
export { projectWithEnv, registerProjectReadRouter } from "./router/project-read-router";
export type { TProjectReadRouterDeps } from "./router/project-read-router";
export type {
  TProjectDetails,
  TProjectFilter,
  TProjectListing,
  TProjectReadsService,
  TProjectSearchResult
} from "./services/project-reads/service";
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
  orgDetailsService: TOrgDetailsService;
  secretsEnvironmentService: TSecretsEnvironmentService;
  secretsPermissionService: TSecretsPermissionService;
};

// The project admin plane: what only routes, workers and legacy orchestrators call, never a product. Built after the
// products, so it may depend on them; products depend on Projects Core only.
export class ProjectManagementModule {
  readonly projectLifecycleService: TProjectLifecycleService;

  readonly projectMembershipService: TProjectMembershipService;

  readonly projectRoleService: TProjectRoleService;

  readonly projectReadsService: TProjectReadsService;

  constructor({
    db,
    projectsService,
    projectPermissionService,
    orgPermissionService,
    membershipService,
    roleService,
    eventEmitterService,
    licenseService,
    orgDetailsService,
    secretsEnvironmentService,
    secretsPermissionService
  }: TProjectManagementDeps) {
    const transactionRunner = new TransactionRunner<TProjectManagementStores>(db, (_trx, locks) => ({ locks }));
    this.projectLifecycleService = new ProjectLifecycleService(
      projectPermissionService,
      orgPermissionService,
      projectsService,
      membershipService,
      eventEmitterService
    );
    this.projectMembershipService = new ProjectMembershipService(
      orgPermissionService,
      membershipService,
      projectsService,
      transactionRunner,
      projectPermissionService,
      licenseService
    );
    this.projectReadsService = new ProjectReadsService(
      projectsService,
      membershipService,
      orgPermissionService,
      orgDetailsService,
      projectPermissionService,
      roleService,
      secretsEnvironmentService,
      secretsPermissionService
    );
    this.projectRoleService = new ProjectRoleService(
      projectPermissionService,
      licenseService,
      roleService,
      projectsService
    );
  }
}
