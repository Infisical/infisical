import { TDbClient } from "@app/db";
import { ActorContextMemo } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import {
  TActorGrantsService,
  TGroupService,
  TMembershipService,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { ProjectCache } from "./data-access/project-cache";
import { ProjectIdentityStore } from "./data-access/project-identity-store";
import { ProjectLifecycleStore } from "./data-access/project-lifecycle-store";
import { ProjectStore } from "./data-access/project-store";
import { TProjectRoles } from "./models/standard-project-roles";
import { TProjectAccessListener, TProjectFolderGrantPermissions, TProjectsStores } from "./services/dependencies";
import { FolderGrantPermissionsRegistration } from "./services/helpers/folder-grant-permissions-registration";
import { ProjectLifecycleService, TProjectLifecycleService } from "./services/project-lifecycle/service";
import { ProjectMembershipService, TProjectMembershipService } from "./services/project-membership/service";
import { ProjectPermissionService, TProjectPermissionService } from "./services/project-permission/service";
import {
  ProjectResourcePermissionService,
  TProjectResourcePermissionService
} from "./services/project-resource-permission/service";
import { ProjectRoleService, TProjectRoleService } from "./services/project-roles/service";
import { ProjectsService, TProjectsService } from "./services/projects/service";

export * from "./models/project";
export * from "./models/project-deletion";
export { ProjectDeletedEventV1 } from "./services/helpers/project-events";
export * from "./models/project-access";
export * from "./models/permissions/project-oauth-scopes";
export * from "./models/project-permission";
export * from "./models/permissions/project-permission-set";
export * from "./models/project-resource-permission";
export * from "./models/permissions/project-roles";
export * from "./models/standard-project-roles";
export { getPredefinedProjectRoles } from "./models/predefined-project-roles";
export type {
  TGetProjectPermissionInput,
  TProjectPermissionAuditSource,
  TProjectPermissionService,
  TProjectRolePermission
} from "./services/project-permission/service";
export type {
  TGetResourcePermissionInput,
  TProjectResourcePermissionService,
  TResourceRef
} from "./services/project-resource-permission/service";
export type {
  TDeletedProject,
  TProjectLifecycleService,
  TProjectLifecycleTransaction
} from "./services/project-lifecycle/service";
export { ProjectMemberKind, ProjectMemberRules } from "./models/project-member-rules";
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
  TCreateProjectInput,
  TInitialProjectMember,
  TProjectsTransaction,
  TProjectTemplateRole
} from "./services/projects/projects-transaction";
export type { TProjectsService } from "./services/projects/service";
export type {
  TCreateProjectRoleInput,
  TProjectRoleRule,
  TProjectRoleService,
  TProjectRoleView,
  TUpdateProjectRoleInput
} from "./services/project-roles/service";
export type {
  TDeletedProjectView,
  TProjectAccessListener,
  TProjectAccessNotifier,
  TProjectFolderGrantPermissions,
  TProjectName
} from "./services/dependencies";
export { ProjectsAuditEvent } from "./router/audit";
export type { TProjectsAuditLog } from "./router/audit";
export { deletedBySchema, registerDeletedProjectRouter } from "./router/deleted-project-router";
export { registerOrgAdminProjectRouter } from "./router/org-admin-project-router";
export type { TProjectsRouterDeps } from "./router/types";

export type TProjectsDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  actorGrantsService: TActorGrantsService;
  roleService: TRoleService;
  groupService: TGroupService;
  membershipService: TMembershipService;
  eventEmitterService: TEventEmitterService;
  orgPermissionService: TOrgPermissionService;
  licenseService: Pick<TLicenseService, "getPlan">;
  // Only for products whose roles differ from the standard ones.
  projectRoles: TProjectRoles[];
  // Seconds a cached project is served unchecked. 0 checks on every read (tests).
  cacheMarkerTtlSeconds?: number;
  onProjectAccess?: TProjectAccessListener;
};

export class ProjectsModule {
  readonly projectsService: TProjectsService;

  readonly projectPermissionService: TProjectPermissionService;

  readonly projectResourcePermissionService: TProjectResourcePermissionService;

  readonly projectLifecycleService: TProjectLifecycleService;

  readonly projectMembershipService: TProjectMembershipService;

  readonly projectRoleService: TProjectRoleService;

  // What Secrets registers once it is built: the folder-grant-aware project permission that member and privilege
  // changes are checked against. Reading it before the registration throws.
  readonly folderGrantPermissions: TProjectFolderGrantPermissions;

  private readonly folderGrantRegistration = new FolderGrantPermissionsRegistration();

  constructor({
    db,
    keyStore,
    actorGrantsService,
    roleService,
    groupService,
    membershipService,
    eventEmitterService,
    orgPermissionService,
    licenseService,
    projectRoles,
    cacheMarkerTtlSeconds,
    onProjectAccess
  }: TProjectsDeps) {
    this.folderGrantPermissions = this.folderGrantRegistration;
    const connection = poolStoreConnection(db);
    const projectStore = new ProjectStore(connection);
    this.projectPermissionService = new ProjectPermissionService(
      projectStore,
      new ProjectCache(keyStore, cacheMarkerTtlSeconds),
      actorGrantsService,
      roleService,
      groupService,
      projectRoles,
      new ActorContextMemo(),
      onProjectAccess
    );
    this.projectResourcePermissionService = new ProjectResourcePermissionService(
      this.projectPermissionService,
      orgPermissionService,
      actorGrantsService
    );
    const transactionRunner = new TransactionRunner<TProjectsStores>(db, (trx, locks) => ({
      projectStore: new ProjectStore(singleStoreConnection(trx)),
      projectLifecycleStore: new ProjectLifecycleStore(singleStoreConnection(trx)),
      projectIdentityStore: new ProjectIdentityStore(singleStoreConnection(trx)),
      locks
    }));
    this.projectsService = new ProjectsService(
      projectStore,
      new ProjectIdentityStore(connection),
      transactionRunner,
      membershipService
    );
    this.projectLifecycleService = new ProjectLifecycleService(
      this.projectPermissionService,
      orgPermissionService,
      new ProjectLifecycleStore(connection),
      transactionRunner,
      membershipService,
      eventEmitterService
    );
    this.projectMembershipService = new ProjectMembershipService(
      this.folderGrantPermissions,
      orgPermissionService,
      membershipService,
      projectStore,
      transactionRunner,
      this.projectPermissionService,
      licenseService
    );
    this.projectRoleService = new ProjectRoleService(
      this.projectPermissionService,
      licenseService,
      roleService,
      projectStore
    );
  }

  // Secrets, built after Projects, hands over its folder-grant-aware project permission here once.
  registerFolderGrantPermissions(permissions: TProjectFolderGrantPermissions): void {
    this.folderGrantRegistration.register(permissions);
  }

  // Refuses to start a server whose createDomains forgot the registration, rather than failing the first request.
  start(): void {
    if (!this.folderGrantRegistration.isRegistered()) {
      throw new Error(
        "Projects' folder grant permissions were never registered. Call registerFolderGrantPermissions in createDomains."
      );
    }
  }
}
