import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { TProjectAccessListener, TProjectRoles } from "@app/domains/platform/projects/ce/module";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";

import { ProjectLifecycleService } from "../services/project-lifecycle/service";
import { ProjectMembershipService } from "../services/project-membership/service";
import { TProjectManagementStores } from "../services/stores";

// Projects Core and Access Control in memory (see buildProjects), plus Project Management's services on top of them.
export const buildProjectManagement = ({
  projectRoles = [],
  onProjectAccess,
  licenseService = new FakeLicenseService()
}: {
  projectRoles?: TProjectRoles[];
  onProjectAccess?: TProjectAccessListener;
  licenseService?: FakeLicenseService;
} = {}) => {
  const projects = buildProjects({ projectRoles, onProjectAccess });
  const transactionRunner = new InMemoryTransactionRunner<TProjectManagementStores>(
    {
      snapshot: () => projects.projectLifecycleStore.snapshot(),
      restore: (s) => projects.projectLifecycleStore.restoreSnapshot(s)
    },
    (locks) => ({ locks })
  );
  const projectLifecycleService = new ProjectLifecycleService(
    projects.projectPermissionService,
    projects.orgPermissionService,
    projects.projectsService,
    projects.membershipService,
    projects.eventEmitterService
  );
  const projectMembershipService = new ProjectMembershipService(
    projects.folderGrantPermissions,
    projects.orgPermissionService,
    projects.membershipService,
    projects.projectsService,
    transactionRunner,
    projects.projectPermissionService,
    licenseService
  );
  return { ...projects, licenseService, projectLifecycleService, projectMembershipService };
};
