import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, ProjectType, RESOURCE_SCOPE } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ActorType } from "@app/lib/auth/actor-types";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import { TResourceRoles } from "../../models/project-resource-permission";
import { buildProjects } from "../../testing/build-projects";
import { TProjectAccessListener } from "../dependencies";

type TSet = ["read" | "edit", "thing"];

const read = { action: "read", subject: "thing" } as const;
const edit = { action: "edit", subject: "thing" } as const;

const roles: TResourceRoles<TSet> = {
  resourceType: "pam-folder",
  rulesFor: (grant) => {
    if (grant.isBuiltIn("viewer")) return [read];
    throw new EntityNotFoundError({ message: `Role '${grant.builtInSlug()}' not found` });
  },
  projectAdminRules: (): TPermissionRule<TSet>[] => [edit]
};

const arrange = ({ onProjectAccess }: { onProjectAccess?: TProjectAccessListener } = {}) => {
  const projects = buildProjects({ onProjectAccess });
  const org = actorOrg();
  const orgId = org.id;
  const projectId = projects.projectStore.add({ orgId, type: ProjectType.PAM }).id;
  const userId = randomUUID();
  const actor = (oauthScopes?: string[]) =>
    actorContext({
      principal: userPrincipal({ id: userId, oauth: oauthScopes ? { clientId: "c", scopes: oauthScopes } : undefined }),
      org
    });
  const addOrgRole = () =>
    projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role: OrgMembershipRole.NoAccess }]
    });
  const addProjectRole = (role: string) =>
    projects.seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId }, roles: [{ role }] });
  const addResourceRole = (resourceId: string, role: string) =>
    projects.seed.membership({
      scope: RESOURCE_SCOPE,
      orgId,
      projectId,
      resourceType: "pam-folder",
      resourceId,
      actor: { userId },
      roles: [{ role }]
    });
  const get = (
    resourceIds: string[],
    { oauthScopes, type = ProjectType.PAM }: { oauthScopes?: string[]; type?: ProjectType } = {}
  ) =>
    projects.projectResourcePermissionService.getResourcePermission<TSet>({
      actor: actor(oauthScopes),
      projectId,
      type,
      resources: resourceIds.map((resourceId) => ({ resourceType: "pam-folder", resourceId })),
      roles
    });
  return { get, actor, addOrgRole, addProjectRole, addResourceRole, orgId, projectId, projects, userId };
};

describe("ProjectResourcePermissionService.getResourcePermission", () => {
  test("should read the resource memberships with the caller's read option", async () => {
    // Setup
    const { actor, addProjectRole, addResourceRole, projectId, projects } = arrange();
    await addProjectRole(ProjectMembershipRole.Member);
    await addResourceRole("f1", "viewer");
    const getActorGrants = vi.spyOn(projects.actorGrantsService, "getActorGrants");

    // Action
    await projects.projectResourcePermissionService.getResourcePermission<TSet>(
      {
        actor: actor(),
        projectId,
        type: ProjectType.PAM,
        resources: [{ resourceType: "pam-folder", resourceId: "f1" }],
        roles
      },
      { readFrom: ReadFrom.Primary }
    );

    // Assert
    expect(getActorGrants).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ scope: RESOURCE_SCOPE, resourceId: "f1" }) as unknown
      }),
      { readFrom: ReadFrom.Primary }
    );
  });

  test("should give a project member the rules of its role on the resource", async () => {
    // Setup
    const { get, addProjectRole, addResourceRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Member);
    await addResourceRole("f1", "viewer");

    // Action
    const permission = await get(["f1"]);

    // Assert
    expect([permission.can(read), permission.can(edit)]).toEqual([true, false]);
    expect(permission.isImplicitAdmin).toBe(false);
  });

  test("should add the project-admin rules on top of a project admin's own role", async () => {
    // Setup
    const { get, addProjectRole, addResourceRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Admin);
    await addResourceRole("f1", "viewer");

    // Action
    const permission = await get(["f1"]);

    // Assert
    expect([permission.can(read), permission.can(edit)]).toEqual([true, true]);
    expect(permission.isImplicitAdmin).toBe(false);
  });

  test("should give a project admin with no role on the resource the project-admin rules alone", async () => {
    // Setup
    const { get, addProjectRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const permission = await get(["f1"]);

    // Assert
    expect([permission.can(read), permission.can(edit)]).toEqual([false, true]);
    expect(permission.isImplicitAdmin).toBe(true);
  });

  test("should give a custom project role slugged admin the project-admin rules", async () => {
    // Setup
    const { get, projects, orgId, projectId, actor } = arrange();
    const role = await projects.seed.role({ owner: { projectId }, slug: ProjectMembershipRole.Admin });
    await projects.seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId: actor().principal.id },
      roles: [{ role: ProjectMembershipRole.Custom, customRoleId: role.id }]
    });

    // Action
    const permission = await get(["f1"]);

    // Assert
    expect(permission.can(edit)).toBe(true);
    expect(permission.isImplicitAdmin).toBe(true);
  });

  test("should refuse a project member with no role on the resource", async () => {
    // Setup
    const { get, addProjectRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Member);

    // Action
    const result = get(["f1"]);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toMatchObject({
      message: "You are not a member of this pam-folder.",
      hasDefaultName: true
    });
  });

  test("should report the member's project access, with its attributes, before refusing it on the resource", async () => {
    // Setup
    const onProjectAccess = vi.fn<TProjectAccessListener>();
    const { get, addProjectRole, projects, orgId, projectId, userId } = arrange({ onProjectAccess });
    await addProjectRole(ProjectMembershipRole.Member);
    await projects.seed.attribute({ orgId, actor: { userId }, key: "team", value: "backend" });

    // Action
    const result = get(["f1"]);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(onProjectAccess).toHaveBeenCalledTimes(1);
    const [{ project, grants }] = onProjectAccess.mock.calls[0];
    expect(project.id).toBe(projectId);
    expect(grants.attributeMap()).toEqual({ team: "backend" });
  });

  test("should not report a project access for an org member who is not in the project", async () => {
    // Setup
    const onProjectAccess = vi.fn<TProjectAccessListener>();
    const { get, addOrgRole, addResourceRole } = arrange({ onProjectAccess });
    await addOrgRole();
    await addResourceRole("f1", "viewer");

    // Action
    await get(["f1"]);

    // Assert
    expect(onProjectAccess).not.toHaveBeenCalled();
  });

  test("should allow an org member who is not in the project but holds a role on the resource", async () => {
    // Setup
    const { get, addOrgRole, addResourceRole } = arrange();
    await addOrgRole();
    await addResourceRole("f1", "viewer");

    // Action
    const permission = await get(["f1"]);

    // Assert
    expect(permission.can(read)).toBe(true);
  });

  test("should refuse an org member who is in neither the project nor the resource", async () => {
    // Setup
    const { get, addOrgRole } = arrange();
    await addOrgRole();

    // Action
    const result = get(["f1"]);

    // Assert
    await expect(result).rejects.toThrow("You are not a member of this pam-folder.");
  });

  test("should refuse someone outside the org with the org's refusal, even with a role on the resource", async () => {
    // Setup
    const { get, addResourceRole, orgId } = arrange();
    await addResourceRole("f1", "viewer");

    // Action
    const result = get(["f1"]);

    // Assert
    await expect(result).rejects.toThrow(`You are not a member of this organization with ID ${orgId}.`);
  });

  test("should combine the roles held on several resources", async () => {
    // Setup
    const { get, addProjectRole, addResourceRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Member);
    await addResourceRole("folder", "viewer");

    // Action
    const permission = await get(["folder", "account"]);

    // Assert
    expect(permission.can(read)).toBe(true);
  });

  test("should give a delegated OAuth token nothing on a resource, even a project admin's", async () => {
    // Setup
    const { get, addProjectRole, addResourceRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Admin);
    await addResourceRole("f1", "viewer");

    // Action
    const permission = await get(["f1"], { oauthScopes: ["secrets:read"] });

    // Assert
    expect(permission.rules).toEqual([]);
    expect(permission.isImplicitAdmin).toBe(false);
  });

  describe("a delegated OAuth token on a product whose roles define scope rules", () => {
    const scopedRoles: TResourceRoles<TSet> = {
      ...roles,
      oauthScopeRules: {
        [OauthScope.CertificateManagerRead]: [{ subject: "thing", actions: ["read"] }],
        [OauthScope.CertificateManagerWrite]: [{ subject: "thing", actions: ["edit"] }]
      }
    };
    const getScoped = ({ projects, actor, projectId }: ReturnType<typeof arrange>, oauthScopes: OauthScope[]) =>
      projects.projectResourcePermissionService.getResourcePermission<TSet>({
        actor: actor(oauthScopes),
        projectId,
        type: ProjectType.PAM,
        resources: [{ resourceType: "pam-folder", resourceId: "f1" }],
        roles: scopedRoles
      });

    test("should narrow the roles a project member holds on the resource to what its scopes allow", async () => {
      // Setup
      const context = arrange();
      await context.addProjectRole(ProjectMembershipRole.Admin);
      await context.addResourceRole("f1", "viewer");

      // Action
      const readOnly = await getScoped(context, [OauthScope.CertificateManagerRead]);
      const writeOnly = await getScoped(context, [OauthScope.CertificateManagerWrite]);

      // Assert
      expect([readOnly.can(read), readOnly.can(edit)]).toEqual([true, false]);
      expect([writeOnly.can(read), writeOnly.can(edit)]).toEqual([false, true]);
    });

    test("should narrow a project admin with no role on the resource the same way", async () => {
      // Setup
      const context = arrange();
      await context.addProjectRole(ProjectMembershipRole.Admin);

      // Action
      const readOnly = await getScoped(context, [OauthScope.CertificateManagerRead]);
      const writeOnly = await getScoped(context, [OauthScope.CertificateManagerWrite]);

      // Assert
      expect(readOnly.can(edit)).toBe(false);
      expect(writeOnly.can(edit)).toBe(true);
    });
  });

  test("should refuse a check for another product's project type", async () => {
    // Setup
    const { get, addProjectRole, addResourceRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Admin);
    await addResourceRole("f1", "viewer");

    // Action
    const result = get(["f1"], { type: ProjectType.CertificateManager });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("should refuse a machine principal that is neither a user nor an identity", async () => {
    // Setup
    const { projects, projectId } = arrange();

    // Action
    const result = projects.projectResourcePermissionService.getResourcePermission<TSet>({
      actor: actorContext({ principal: { type: ActorType.KMIP_SERVER, id: randomUUID() }, org: actorOrg() }),
      projectId,
      type: ProjectType.PAM,
      resources: [{ resourceType: "pam-folder", resourceId: "f1" }],
      roles
    });

    // Assert
    await expect(result).rejects.toThrow("Invalid actor provided");
  });
});
