import { AccessScope, OrgMembershipRole, OrgMembershipStatus, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";
import { InMemoryIdentityStore } from "@app/domains/platform/machine-identities/ce/testing/in-memory-identity-store";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { buildSecretsEnvironmentService } from "@app/domains/secrets-manager/secrets/ce/testing/build-environment-service";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";

import { ProjectManagementModule } from "../../module";

const viewer = [{ role: ProjectMembershipRole.Viewer, isTemporary: false }];

// An identity whose org membership is deactivated keeps its org row, so only the org access check stands between it
// and a new project membership. This runs that check on Postgres rows.
describe("IdentityProjectMembershipService.createMembership on Postgres", () => {
  const h = setupIntegration();

  const arrange = async () => {
    const { org, admin, project } = await h.factories.tenant();
    const identityStore = new InMemoryIdentityStore();
    const eventEmitterService = new FakeEventEmitterService();
    const accessControl = accessControlServices(h.db, eventEmitterService);
    const organizations = buildOrganizationsModule(h.db);
    const projects = buildProjectsModule(h.db, { projectRoles: [], eventEmitterService });
    // Folder grants add nothing here, so the permission with them is Projects Core's own.
    const secretsPermissionService = new FakeSecretsPermissionService();
    secretsPermissionService.getProjectPermissionWithFolderGrants = (input) =>
      projects.projectPermissionService.getProjectPermission(input);
    const { identityProjectMembershipService: service } = new ProjectManagementModule({
      db: h.db,
      projectsService: projects.projectsService,
      projectPermissionService: projects.projectPermissionService,
      orgPermissionService: organizations.orgPermissionService,
      membershipService: accessControl.membershipService,
      roleService: accessControl.roleService,
      eventEmitterService,
      licenseService: new FakeLicenseService(),
      organizationsService: organizations.organizationsService,
      secretsEnvironmentService: buildSecretsEnvironmentService(h.db),
      secretsPermissionService,
      keyStore: new InMemoryKeyStore(),
      identityService: new FakeIdentityService(identityStore),
      usageMeteringService: new FakeUsageMeteringService(),
      templateManagedResources: { assertNotManaged: async () => undefined }
    });

    const addIdentity = async ({ isActive }: { isActive: boolean }) => {
      const [row] = await h
        .db(TableName.Identity)
        .insert({ name: `bot-${isActive ? "active" : "inactive"}`, orgId: org.id })
        .returning("*");
      const identity = Identity.restore({ ...row, projectId: null, authMethod: null, version: null });
      await identityStore.insert(identity);
      const [membership] = await h
        .db(TableName.Membership)
        .insert({
          scope: AccessScope.Organization,
          scopeOrgId: org.id,
          actorIdentityId: identity.id,
          status: OrgMembershipStatus.Accepted,
          isActive
        })
        .returning("*");
      await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role: OrgMembershipRole.Member });
      return identity.id;
    };
    const add = (identityId: string) =>
      service.createMembership({
        actor: actorContext({ principal: userPrincipal({ id: admin.id }), org: actorOrg({ id: org.id }) }),
        projectId: project.id,
        identityId,
        roles: viewer
      });
    const projectRows = (identityId: string) =>
      h.db(TableName.Membership).where({ scopeProjectId: project.id, actorIdentityId: identityId });

    return { addIdentity, add, projectRows };
  };

  test("should refuse to add an identity whose org membership is deactivated to a project", async () => {
    // Setup
    const { addIdentity, add, projectRows } = await arrange();
    const active = await addIdentity({ isActive: true });
    const inactive = await addIdentity({ isActive: false });
    await expect(add(active)).resolves.toMatchObject({ actorIdentityId: active });

    // Action
    const result = add(inactive);

    // Assert
    await expect(result).rejects.toThrow(`Machine identity '${inactive}' is not an active member of this organization`);
    expect(await projectRows(inactive)).toEqual([]);
  });
});
