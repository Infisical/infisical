import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { TProjectAccessListener, TProjectRoles } from "@app/domains/platform/projects/ce/module";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";
import { FakeSecretsEnvironmentService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-environment-service";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";

import { TProjectManagementStores, TTemplateManagedResources } from "../services/dependencies";
import { ProjectMembershipService } from "../services/project-membership/service";
import { ProjectRoleService } from "../services/project-roles/service";
import { ProjectManagementService } from "../services/projects/service";

// In-memory Projects Core and Access Control (see buildProjects) with Project Management on top.
export const buildProjectManagement = ({
  projectRoles = [],
  onProjectAccess,
  licenseService = new FakeLicenseService(),
  templateManagedResources = { assertNotManaged: async () => undefined }
}: {
  projectRoles?: TProjectRoles[];
  onProjectAccess?: TProjectAccessListener;
  licenseService?: FakeLicenseService;
  templateManagedResources?: TTemplateManagedResources;
} = {}) => {
  const projects = buildProjects({ projectRoles, onProjectAccess });
  const transactionRunner = new InMemoryTransactionRunner<TProjectManagementStores>(
    {
      snapshot: () => projects.projectStore.snapshot(),
      restore: (s) => projects.projectStore.restoreSnapshot(s)
    },
    (locks) => ({ locks })
  );
  // Folder grants add nothing here, so the permission with them is Projects Core's own.
  const secretsPermissionService = new FakeSecretsPermissionService();
  secretsPermissionService.getProjectPermissionWithFolderGrants = (input) =>
    projects.projectPermissionService.getProjectPermission(input);
  const projectMembershipService = new ProjectMembershipService(
    projects.orgPermissionService,
    projects.membershipService,
    projects.projectsService,
    transactionRunner,
    projects.projectPermissionService,
    licenseService,
    secretsPermissionService,
    templateManagedResources
  );
  const organizationsService = new FakeOrganizationsService();
  const secretsEnvironmentService = new FakeSecretsEnvironmentService();
  const projectManagementService = new ProjectManagementService(
    projects.projectPermissionService,
    projects.orgPermissionService,
    projects.projectsService,
    projects.membershipService,
    projects.eventEmitterService,
    organizationsService,
    projects.roleService,
    secretsEnvironmentService,
    new FakeSecretsPermissionService()
  );
  const projectRoleService = new ProjectRoleService(
    projects.projectPermissionService,
    licenseService,
    projects.roleService,
    projects.projectsService,
    templateManagedResources
  );
  return {
    ...projects,
    licenseService,
    organizationsService,
    secretsEnvironmentService,
    secretsPermissionService,
    projectManagementTransactionRunner: transactionRunner,
    projectManagementService,
    projectMembershipService,
    projectRoleService
  };
};
