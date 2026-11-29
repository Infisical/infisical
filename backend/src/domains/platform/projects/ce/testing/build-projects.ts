import { ActorContextMemo } from "@app/domains/lib/actor-context";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { TProjectRoles } from "../models/standard-project-roles";
import { TProjectAccessListener, TProjectFolderGrantPermissions, TProjectsStores } from "../services/dependencies";
import { ProjectLifecycleService } from "../services/project-lifecycle/service";
import { ProjectMembershipService } from "../services/project-membership/service";
import { ProjectPermissionService } from "../services/project-permission/service";
import { ProjectResourcePermissionService } from "../services/project-resource-permission/service";
import { InMemoryProjectCache } from "./in-memory-project-cache";
import { InMemoryProjectLifecycleStore } from "./in-memory-project-lifecycle-store";
import { InMemoryProjectStore } from "./in-memory-project-store";

// In-memory projects and Access Control, the lifecycle on its own in-memory rows (`projectLifecycleStore.add`), plus the real org permission service on the same grants. `seed` writes
// memberships, roles and privileges; `projectStore.add` writes projects.
export const buildProjects = ({
  projectRoles = [],
  onProjectAccess,
  licenseService = new FakeLicenseService()
}: {
  projectRoles?: TProjectRoles[];
  onProjectAccess?: TProjectAccessListener;
  licenseService?: FakeLicenseService;
} = {}) => {
  const accessControl = buildAccessControl();
  const projectStore = new InMemoryProjectStore();
  const projectCache = new InMemoryProjectCache();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const projectPermissionService = new ProjectPermissionService(
    projectStore,
    projectCache,
    accessControl.actorGrantsService,
    accessControl.roleService,
    accessControl.groupService,
    projectRoles,
    new ActorContextMemo(),
    onProjectAccess
  );
  const projectResourcePermissionService = new ProjectResourcePermissionService(
    projectPermissionService,
    orgPermissionService,
    accessControl.actorGrantsService
  );
  const projectLifecycleStore = new InMemoryProjectLifecycleStore();
  const notModeled = async () => {
    throw new Error("Project identity counts are not modeled in memory");
  };
  const transactionRunner = new InMemoryTransactionRunner<TProjectsStores>(
    { snapshot: () => projectLifecycleStore.snapshot(), restore: (s) => projectLifecycleStore.restoreSnapshot(s) },
    (locks) => ({
      projectStore,
      projectLifecycleStore,
      projectIdentityStore: {
        countProjectIdentities: notModeled,
        countProjectIdentitiesByKind: notModeled,
        getProjectIdentityOwnershipBreakdown: notModeled
      },
      locks
    })
  );
  const projectLifecycleService = new ProjectLifecycleService(
    projectPermissionService,
    orgPermissionService,
    projectLifecycleStore,
    transactionRunner,
    accessControl.membershipService,
    accessControl.eventEmitterService
  );
  // Stands in for Secrets' registration: the project permission without folder grants.
  const folderGrantPermissions: TProjectFolderGrantPermissions = {
    getProjectPermissionWithFolderGrants: (input) => projectPermissionService.getProjectPermission(input)
  };
  const projectMembershipService = new ProjectMembershipService(
    folderGrantPermissions,
    orgPermissionService,
    accessControl.membershipService,
    projectStore,
    transactionRunner,
    projectPermissionService,
    licenseService
  );
  return {
    ...accessControl,
    licenseService,
    folderGrantPermissions,
    projectMembershipService,
    projectLifecycleStore,
    projectLifecycleService,
    projectsTransactionRunner: transactionRunner,
    projectStore,
    projectCache,
    orgPermissionService,
    projectPermissionService,
    projectResourcePermissionService
  };
};
