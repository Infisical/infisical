import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { TProjectAccessListener, TProjectRoles } from "@app/domains/platform/projects/ce/module";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";
import { buildInMemorySecretsEnvironmentService } from "@app/domains/secrets-manager/secrets/ce/testing/build-environment-service";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";

import { ProjectLifecycleService } from "../services/project-lifecycle/service";
import { ProjectMembershipService } from "../services/project-membership/service";
import { ProjectReadsService } from "../services/project-reads/service";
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
    projects.orgPermissionService,
    projects.membershipService,
    projects.projectsService,
    transactionRunner,
    projects.projectPermissionService,
    licenseService
  );
  const environments = buildInMemorySecretsEnvironmentService();
  // A user's orgs and their sub-orgs, as Organizations lists them; a test sets the entries it needs.
  const userOrgTrees = new Map<string, { id: string; subOrganizations: { id: string }[] }[]>();
  const projectReadsService = new ProjectReadsService(
    projects.projectsService,
    projects.membershipService,
    projects.orgPermissionService,
    {
      listUserOrganizationsWithSubOrgs: async (userId: string) => (userOrgTrees.get(userId) ?? []) as never
    },
    projects.projectPermissionService,
    projects.roleService,
    environments.secretsEnvironmentService,
    new FakeSecretsPermissionService()
  );
  return {
    ...projects,
    licenseService,
    projectLifecycleService,
    projectMembershipService,
    projectReadsService,
    environmentStore: environments.store,
    userOrgTrees
  };
};
