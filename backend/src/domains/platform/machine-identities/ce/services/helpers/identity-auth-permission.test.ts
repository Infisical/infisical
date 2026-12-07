import { randomUUID } from "node:crypto";

import { createMongoAbility, MongoAbility } from "@casl/ability";
import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PERMISSION_BOUNDARY_ERROR_NAME, PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import {
  orgAdminPermissions,
  orgMemberPermissions,
  OrgPermissionIdentityActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSet,
  ProjectPermissionSub,
  projectAdminPermissions,
  projectMemberPermissions
} from "@app/domains/platform/projects/ce/module";
import { buildProjects } from "@app/domains/platform/projects/ce/testing/build-projects";
import { ActorType } from "@app/lib/auth/actor-types";

import { assertIdentityAuthAccessAllowed } from "./identity-auth-permission";

const orgAdmin = createMongoAbility<MongoAbility<OrgPermissionSet>>(orgAdminPermissions);
const orgMember = createMongoAbility<MongoAbility<OrgPermissionSet>>(orgMemberPermissions);
const orgEditAuthOnly = createMongoAbility<MongoAbility<OrgPermissionSet>>([
  { action: OrgPermissionIdentityActions.EditAuth, subject: OrgPermissionSubjects.Identity },
  { action: OrgPermissionIdentityActions.RevokeAuth, subject: OrgPermissionSubjects.Identity }
]);
const orgCreateTokenOnly = createMongoAbility<MongoAbility<OrgPermissionSet>>([
  { action: OrgPermissionIdentityActions.CreateToken, subject: OrgPermissionSubjects.Identity }
]);
const noAccess = createMongoAbility<MongoAbility>([]);

const projectAdmin = createMongoAbility<MongoAbility<ProjectPermissionSet>>(projectAdminPermissions);
const projectMember = createMongoAbility<MongoAbility<ProjectPermissionSet>>(projectMemberPermissions);
const projectEditAuthOnly = createMongoAbility<MongoAbility<ProjectPermissionSet>>([
  { action: ProjectPermissionIdentityActions.EditAuth, subject: ProjectPermissionSub.Identity }
]);
const projectCreateTokenOnly = createMongoAbility<MongoAbility<ProjectPermissionSet>>([
  { action: ProjectPermissionIdentityActions.CreateToken, subject: ProjectPermissionSub.Identity }
]);
const projectEditAuthOnOtherIdentity = createMongoAbility<MongoAbility<ProjectPermissionSet>>([
  {
    action: ProjectPermissionIdentityActions.EditAuth,
    subject: ProjectPermissionSub.Identity,
    conditions: { identityId: "identity-2" }
  }
]);

type TScopeCall = { scope: AccessScope; orgId: string; projectId?: string };
type TPrincipal = { actorId: string; actorType: ActorType };

const runBoundary = async ({
  shouldUseNewPrivilegeSystem = false,
  actorPermission,
  targetPermissions,
  projectId,
  action = OrgPermissionIdentityActions.EditAuth,
  scopeCalls = [],
  roleLookups = [],
  principals = []
}: {
  shouldUseNewPrivilegeSystem?: boolean;
  actorPermission: MongoAbility;
  targetPermissions: MongoAbility[];
  projectId?: string;
  action?: OrgPermissionIdentityActions.EditAuth | OrgPermissionIdentityActions.CreateToken;
  scopeCalls?: TScopeCall[];
  roleLookups?: string[];
  principals?: TPrincipal[];
}) => {
  const toPermission = (ability: MongoAbility) => Permission.fromRules({ rules: ability.rules as never });
  const actorPermissionOf = (ability: MongoAbility) =>
    ActorPermission.of({ rules: ability.rules as never, usesNewPrivilegeSystem: shouldUseNewPrivilegeSystem });
  // One permission per grant. Like the real thing, direct, group-inherited and additional-privilege grants all
  // look the same by the time they reach the boundary.
  const grantPermissions = (scopeData: TScopeCall, target: { type: ActorType; id: string }) => {
    scopeCalls.push(scopeData);
    principals.push({ actorId: target.id, actorType: target.type });
    roleLookups.push(scopeData.projectId ? "project" : "org");
    return Promise.resolve(targetPermissions.map(toPermission));
  };
  type TGrantInput = { actor: { type: ActorType; id: string }; orgId: string; projectId: string };
  const deps = {
    orgPermissionService: {
      getOrgPermission: () => Promise.resolve(actorPermissionOf(actorPermission)),
      getGrantPermissions: (input: TGrantInput) =>
        grantPermissions({ scope: AccessScope.Organization, orgId: input.orgId }, input.actor)
    },
    projectPermissionService: {
      getGrantPermissions: (input: TGrantInput) =>
        grantPermissions({ scope: AccessScope.Project, orgId: input.orgId, projectId: input.projectId }, input.actor)
    },
    folderGrantPermissions: {
      getProjectPermissionWithFolderGrants: () => Promise.resolve(actorPermissionOf(actorPermission)),
      getFolderGrantPermissions: () => Promise.resolve([])
    },
    actorGrantsService: { getActorGrants: () => Promise.resolve({}) }
  } as unknown as Parameters<typeof assertIdentityAuthAccessAllowed>[0];

  const actor = {
    principal: { type: ActorType.USER, id: "user-1" },
    org: { id: "org-1", shouldUseNewPrivilegeSystem }
  } as unknown as TActorContext;

  await assertIdentityAuthAccessAllowed(deps, {
    identityId: "identity-1",
    identityName: "identity-one",
    orgId: "org-1",
    projectId,
    action,
    baseMessage: "Failed to add token auth to identity with more privileged role",
    actor
  });
};

const EDIT = { action: OrgPermissionIdentityActions.EditAuth as const };
const CREATE_TOKEN = { action: OrgPermissionIdentityActions.CreateToken as const };
const PROJECT = { projectId: "project-1" };

describe("assertIdentityAuthAccessAllowed", () => {
  test("should let an org admin configure a member identity's auth", async () => {
    // Setup
    const input = { actorPermission: orgAdmin, targetPermissions: [orgMember] };

    // Action
    const result = runBoundary(input);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should bound an edit-auth-only org actor by every org grant the target holds", async () => {
    // Setup
    const single = { actorPermission: orgEditAuthOnly, targetPermissions: [orgAdmin] };
    const several = { actorPermission: orgEditAuthOnly, targetPermissions: [orgEditAuthOnly, orgAdmin] };

    // Action
    const results = [
      runBoundary(single),
      runBoundary(several),
      runBoundary({ actorPermission: orgAdmin, targetPermissions: [orgMember, orgAdmin] })
    ];

    // Assert
    await expect(results[0]).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    await expect(results[1]).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    await expect(results[2]).resolves.toBeUndefined();
  });

  test("should resolve the target's own grants in organization scope", async () => {
    // Setup
    const scopeCalls: TScopeCall[] = [];
    const principals: TPrincipal[] = [];

    // Action
    await runBoundary({ actorPermission: orgAdmin, targetPermissions: [orgMember], scopeCalls, principals });

    // Assert
    expect(scopeCalls).toEqual([{ scope: AccessScope.Organization, orgId: "org-1" }]);
    expect(principals).toEqual([{ actorId: "identity-1", actorType: ActorType.IDENTITY }]);
  });

  test("should need only the org action, and look nothing up, under the new privilege system", async () => {
    // Setup
    const scopeCalls: TScopeCall[] = [];
    const roleLookups: string[] = [];

    // Action
    const allowed = runBoundary({
      shouldUseNewPrivilegeSystem: true,
      actorPermission: orgEditAuthOnly,
      targetPermissions: [orgAdmin],
      scopeCalls,
      roleLookups
    });
    const refused = runBoundary({
      shouldUseNewPrivilegeSystem: true,
      actorPermission: orgMember,
      targetPermissions: [orgMember]
    });

    // Assert
    await expect(allowed).resolves.toBeUndefined();
    await expect(refused).rejects.toThrow(PermissionDeniedError);
    expect(scopeCalls).toEqual([]);
    expect(roleLookups).toEqual([]);
  });

  test("should let a project admin configure a member identity's auth and bound an edit-auth-only one", async () => {
    // Setup
    const admin = { actorPermission: projectAdmin, targetPermissions: [projectMember], ...PROJECT };
    const editOnly = { actorPermission: projectEditAuthOnly, targetPermissions: [projectAdmin], ...PROJECT };

    // Action
    const results = [runBoundary(admin), runBoundary(editOnly)];

    // Assert
    await expect(results[0]).resolves.toBeUndefined();
    await expect(results[1]).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("should resolve the target's own grants in project scope", async () => {
    // Setup
    const scopeCalls: TScopeCall[] = [];
    const principals: TPrincipal[] = [];

    // Action
    await runBoundary({
      actorPermission: projectAdmin,
      targetPermissions: [projectMember],
      ...PROJECT,
      scopeCalls,
      principals
    });

    // Assert
    expect(scopeCalls).toEqual([{ scope: AccessScope.Project, orgId: "org-1", projectId: "project-1" }]);
    expect(principals).toEqual([{ actorId: "identity-1", actorType: ActorType.IDENTITY }]);
  });

  test("should need only the project action, and look nothing up, under the new privilege system", async () => {
    // Setup
    const scopeCalls: TScopeCall[] = [];
    const roleLookups: string[] = [];

    // Action
    const allowed = runBoundary({
      shouldUseNewPrivilegeSystem: true,
      actorPermission: projectEditAuthOnly,
      targetPermissions: [projectAdmin],
      ...PROJECT,
      scopeCalls,
      roleLookups
    });
    const refused = runBoundary({
      shouldUseNewPrivilegeSystem: true,
      actorPermission: projectMember,
      targetPermissions: [projectMember],
      ...PROJECT
    });

    // Assert
    await expect(allowed).resolves.toBeUndefined();
    await expect(refused).rejects.toThrow(PermissionDeniedError);
    expect(scopeCalls).toEqual([]);
    expect(roleLookups).toEqual([]);
  });

  // The legacy boundary only compares grants, so covering the target is not enough: a no-access org identity that is
  // admin in projects has no org grants, so anyone could otherwise mint it a credential.
  test("should require the action on the legacy privilege system even when the actor covers the target", async () => {
    // Setup
    const cases = [
      { actorPermission: orgMember, targetPermissions: [noAccess], ...CREATE_TOKEN },
      { actorPermission: orgMember, targetPermissions: [orgMember], ...EDIT },
      { actorPermission: projectMember, targetPermissions: [noAccess], ...PROJECT },
      { actorPermission: projectEditAuthOnOtherIdentity, targetPermissions: [noAccess], ...PROJECT }
    ];

    // Action
    const results = cases.map((input) => runBoundary(input));

    // Assert
    await Promise.all(results.map((result) => expect(result).rejects.toThrow(PermissionDeniedError)));
  });

  test("should bound a create-token-only actor and let an admin mint a credential", async () => {
    // Setup
    const refused = [
      { actorPermission: projectCreateTokenOnly, targetPermissions: [projectAdmin], ...PROJECT, ...CREATE_TOKEN },
      { actorPermission: orgCreateTokenOnly, targetPermissions: [orgAdmin], ...CREATE_TOKEN }
    ];
    const allowed = [
      { actorPermission: projectAdmin, targetPermissions: [projectMember], ...PROJECT, ...CREATE_TOKEN },
      { actorPermission: orgAdmin, targetPermissions: [orgMember], ...CREATE_TOKEN }
    ];

    // Action
    const refusals = refused.map((input) => runBoundary(input));
    const allowances = allowed.map((input) => runBoundary(input));

    // Assert
    await Promise.all(
      refusals.map((result) => expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME }))
    );
    await Promise.all(allowances.map((result) => expect(result).resolves.toBeUndefined()));
  });
});

// The cases above hand the boundary its grants. These resolve them through Access Control, so a grant that reaches the
// target only through a group or an additional privilege has to survive the lookup to be compared at all.
describe("assertIdentityAuthAccessAllowed with the target's grants resolved", () => {
  const authEditor = createMongoAbility<MongoAbility>([
    {
      action: [
        OrgPermissionIdentityActions.EditAuth,
        OrgPermissionIdentityActions.RevokeAuth,
        OrgPermissionIdentityActions.CreateToken
      ],
      subject: OrgPermissionSubjects.Identity
    }
  ]);

  const arrange = () => {
    const projects = buildProjects();
    const orgId = randomUUID();
    const projectId = projects.projectStore.add({ orgId }).id;
    const actorPermission = async () =>
      ActorPermission.of({ rules: authEditor.rules as never, usesNewPrivilegeSystem: false });
    const deps = {
      orgPermissionService: {
        getOrgPermission: actorPermission,
        getGrantPermissions: (input: Parameters<typeof projects.orgPermissionService.getGrantPermissions>[0]) =>
          projects.orgPermissionService.getGrantPermissions(input)
      },
      projectPermissionService: projects.projectPermissionService,
      folderGrantPermissions: {
        getProjectPermissionWithFolderGrants: actorPermission,
        getFolderGrantPermissions: async () => []
      },
      actorGrantsService: projects.actorGrantsService
    } as unknown as Parameters<typeof assertIdentityAuthAccessAllowed>[0];
    const actor = {
      principal: { type: ActorType.IDENTITY, id: randomUUID() },
      org: { id: orgId, shouldUseNewPrivilegeSystem: false }
    } as unknown as TActorContext;
    const check = (identityId: string, scopedProjectId?: string) =>
      assertIdentityAuthAccessAllowed(deps, {
        identityId,
        identityName: "target",
        orgId,
        projectId: scopedProjectId,
        action: OrgPermissionIdentityActions.EditAuth,
        baseMessage: "Failed to add token auth to identity with more privileged role",
        actor
      });
    return { ...projects, orgId, projectId, check };
  };

  test("should refuse a target that is admin only through a group, and allow the same target without it", async () => {
    // Setup
    const { seed, orgId, check } = arrange();
    const [groupTarget, control] = [randomUUID(), randomUUID()];
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { identityId: groupTarget },
      roles: [{ role: OrgMembershipRole.NoAccess }]
    });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { identityId: control },
      roles: [{ role: OrgMembershipRole.NoAccess }]
    });
    const group = await seed.group({ orgId });
    await seed.groupMember({ groupId: group.id, identityId: groupTarget });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { groupId: group.id },
      roles: [{ role: OrgMembershipRole.Admin }]
    });

    // Action
    const refused = check(groupTarget);
    const allowed = check(control);

    // Assert
    await expect(refused).rejects.toThrow("more privileged role");
    await expect(refused).rejects.toHaveProperty("name", PERMISSION_BOUNDARY_ERROR_NAME);
    await expect(allowed).resolves.toBeUndefined();
  });

  test("should refuse a project target whose extra reach is an additional privilege, and allow it without one", async () => {
    // Setup
    const { seed, orgId, projectId, check } = arrange();
    const [privilegeTarget, control] = [randomUUID(), randomUUID()];
    await Promise.all(
      [privilegeTarget, control].map((identityId) =>
        seed.membership({
          scope: AccessScope.Project,
          orgId,
          projectId,
          actor: { identityId },
          roles: [{ role: ProjectMembershipRole.NoAccess }]
        })
      )
    );
    await seed.privilege({
      actor: { identityId: privilegeTarget },
      projectId,
      permissions: packRules([
        { action: ProjectPermissionIdentityActions.Delete, subject: ProjectPermissionSub.Identity }
      ])
    });

    // Action
    const refused = check(privilegeTarget, projectId);
    const allowed = check(control, projectId);

    // Assert
    await expect(refused).rejects.toThrow("more privileged role");
    await expect(refused).rejects.toHaveProperty("name", PERMISSION_BOUNDARY_ERROR_NAME);
    await expect(allowed).resolves.toBeUndefined();
  });
});
