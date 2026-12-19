import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { TProjectRoles } from "@app/domains/platform/projects/ce/module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { buildSecretsEnvironmentService } from "@app/domains/secrets-manager/secrets/ce/testing/build-environment-service";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";

import { ProjectManagementModule } from "../module";

// Postgres-backed Projects Core (caches off) and Project Management on it.
export const buildProjectManagementModule = (
  db: TDbClient,
  {
    projectRoles = [],
    eventEmitterService = new FakeEventEmitterService()
  }: { projectRoles?: TProjectRoles[]; eventEmitterService?: TEventEmitterService } = {}
) => {
  const accessControl = accessControlServices(db, eventEmitterService);
  const organizations = buildOrganizationsModule(db);
  const projects = buildProjectsModule(db, { projectRoles, eventEmitterService });
  const projectManagement = new ProjectManagementModule({
    db,
    projectsService: projects.projectsService,
    projectPermissionService: projects.projectPermissionService,
    orgPermissionService: organizations.orgPermissionService,
    membershipService: accessControl.membershipService,
    roleService: accessControl.roleService,
    eventEmitterService,
    licenseService: new FakeLicenseService(),
    organizationsService: organizations.organizationsService,
    secretsEnvironmentService: buildSecretsEnvironmentService(db),
    secretsPermissionService: new FakeSecretsPermissionService(),
    keyStore: new InMemoryKeyStore(),
    identityService: new FakeIdentityService(),
    usageMeteringService: new FakeUsageMeteringService(),
    templateManagedResources: { assertNotManaged: async () => undefined }
  });
  return { projects, projectManagement };
};
