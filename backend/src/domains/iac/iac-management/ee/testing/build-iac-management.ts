import type { TDbClient } from "@app/db";
import { ProjectMembershipRole, ProjectType, TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import type { TPlatformFactories } from "@app/domains/lib/testing/integration";
import { buildPostgresKmsCore } from "@app/domains/platform/kms-core/ce/testing/build-kms-core";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { iacProjectRoles } from "../models/iac-project-roles";
import { IacManagementEeModule } from "../module";

export const buildIacManagement = async (db: TDbClient) => {
  const kmsCore = await buildPostgresKmsCore(db);
  const projects = buildProjectsModule(db, { projectRoles: [iacProjectRoles] });
  return new IacManagementEeModule({
    db,
    projectPermissionService: projects.projectPermissionService,
    projectsService: projects.projectsService,
    kmsDataKeyService: kmsCore.kmsDataKeyService
  });
};

export const createIacProject = async (
  db: TDbClient,
  factories: TPlatformFactories,
  iac: IacManagementEeModule,
  { autoApply = false }: { autoApply?: boolean } = {}
) => {
  const org = await factories.organization();
  const { project } = await factories.project({ orgId: org.id, type: ProjectType.IacManagement, environments: [] });
  const [gateway] = await db(TableName.GatewayV2)
    .insert({ orgId: org.id, name: `gateway-${project.id}` })
    .returning("*");

  const member = async (role: ProjectMembershipRole): Promise<TActorContext> => {
    const user = await factories.user();
    await factories.orgMembership({ orgId: org.id, userId: user.id });
    await factories.projectMembership({ orgId: org.id, projectId: project.id, userId: user.id, role });
    return {
      audit: new FakeActorAuditConfig(),
      principal: {
        type: ActorType.USER,
        id: user.id,
        username: user.username,
        email: user.email ?? null,
        authMethod: AuthMethod.EMAIL,
        isSuperAdmin: false
      },
      org: {
        id: org.id,
        name: org.name,
        rootOrgId: org.id,
        parentOrgId: org.id,
        shouldUseNewPrivilegeSystem: true,
        ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
      }
    };
  };

  const admin = await member(ProjectMembershipRole.Admin);
  await iac.iacProjectSettingsService.setExecutor({
    actor: admin,
    projectId: project.id,
    executor: { gatewayId: gateway.id, gatewayPoolId: null }
  });
  const stack = await iac.iacStackService.createStack({
    actor: admin,
    projectId: project.id,
    name: "default",
    settings: { autoApply }
  });

  return {
    org,
    projectId: project.id,
    stackId: stack.id,
    admin,
    member,
    scope: { gatewayId: gateway.id, gatewayPoolIds: [] as string[] }
  };
};

export const iacState = (serial: number, resources: string[] = []) =>
  Buffer.from(
    JSON.stringify({
      version: 4,
      terraform_version: "1.9.0",
      serial,
      lineage: "3f0f6f4e-0000-4000-8000-000000000001",
      outputs: {},
      resources: resources.map((name) => ({
        mode: "managed",
        type: "null_resource",
        name,
        provider: 'provider["registry.opentofu.org/hashicorp/null"]',
        instances: [{ attributes: { id: name } }]
      }))
    })
  );

export const iacPlan = (actions: string[][] = [["create"]]) => ({
  planFile: Buffer.from("plan-file-bytes"),
  planJson: Buffer.from(
    JSON.stringify({ format_version: "1.2", resource_changes: actions.map((a) => ({ change: { actions: a } })) })
  )
});
