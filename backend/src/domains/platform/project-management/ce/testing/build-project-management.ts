import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { TProjectAccessListener, TProjectRoles } from "@app/domains/platform/projects/ce/module";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";
import { FakeSecretsEnvironmentService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-environment-service";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";

import { TProjectManagementStores } from "../services/dependencies";
import { ProjectLifecycleService } from "../services/project-lifecycle/service";
import { ProjectMembershipService } from "../services/project-membership/service";
import { ProjectReadsService } from "../services/project-reads/service";
import { ProjectRoleService } from "../services/project-roles/service";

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
      snapshot: () => projects.projectStore.snapshot(),
      restore: (s) => projects.projectStore.restoreSnapshot(s)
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
    projects.orgPermissionService,
    projects.membershipService,
    projects.projectsService,
    transactionRunner,
    projects.projectPermissionService,
    licenseService
  );
  const organizationsService = new FakeOrganizationsService();
  const secretsEnvironmentService = new FakeSecretsEnvironmentService();
  const projectReadsService = new ProjectReadsService(
    projects.projectsService,
    projects.membershipService,
    projects.orgPermissionService,
    organizationsService,
    projects.projectPermissionService,
    projects.roleService,
    secretsEnvironmentService,
    new FakeSecretsPermissionService()
  );
  const projectRoleService = new ProjectRoleService(
    projects.projectPermissionService,
    licenseService,
    projects.roleService,
    projects.projectsService
  );
  return {
    ...projects,
    licenseService,
    organizationsService,
    secretsEnvironmentService,
    projectLifecycleService,
    projectMembershipService,
    projectReadsService,
    projectRoleService
  };
};
