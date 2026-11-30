import { TDbClient } from "@app/db";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type {
  TProjectFolderGrantPermissions,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";

import { ProjectLifecycleService, TProjectLifecycleService } from "./services/project-lifecycle/service";
import { ProjectMembershipService, TProjectMembershipService } from "./services/project-membership/service";
import { ProjectRoleService, TProjectRoleService } from "./services/project-roles/service";
import { TProjectManagementStores } from "./services/stores";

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
export { ProjectsAuditEvent } from "./router/audit";
export type { TProjectsAuditLog } from "./router/audit";
export { deletedBySchema, registerDeletedProjectRouter } from "./router/deleted-project-router";
export { registerOrgAdminProjectRouter } from "./router/org-admin-project-router";
export type { TProjectsRouterDeps } from "./router/types";

export type TProjectManagementDeps = {
  db: TDbClient;
  projectsService: TProjectsService;
  projectPermissionService: TProjectPermissionService;
  // Projects Core's registration, which Secrets fills after it is built.
  folderGrantPermissions: TProjectFolderGrantPermissions;
  orgPermissionService: TOrgPermissionService;
  membershipService: TMembershipService;
  roleService: TRoleService;
  eventEmitterService: TEventEmitterService;
  licenseService: Pick<TLicenseService, "getPlan">;
};

// The project admin plane: what only routes, workers and legacy orchestrators call, never a product. Built after the
// products, so it may depend on them; products depend on Projects Core only.
export class ProjectManagementModule {
  readonly projectLifecycleService: TProjectLifecycleService;

  readonly projectMembershipService: TProjectMembershipService;

  readonly projectRoleService: TProjectRoleService;

  constructor({
    db,
    projectsService,
    projectPermissionService,
    folderGrantPermissions,
    orgPermissionService,
    membershipService,
    roleService,
    eventEmitterService,
    licenseService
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
      folderGrantPermissions,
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
