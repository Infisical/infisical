import { createMongoAbility, MongoAbility } from "@casl/ability";

import { AccessScope, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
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
import { ActorType } from "@app/lib/auth/actor-types";

import { assertIdentityAuthAccessAllowed } from "./identity-auth-permission-fns";

// Regression guard for the privilege boundary on identity auth-method mutations. Attach and update
// carried none, and revoke carried one only on its org branch, so on the legacy privilege system a
// principal holding `edit-auth` could repoint an identity that outranks it and authenticate as it.
// `orgEditAuthOnly` models the actor that made this reachable: a custom role with `edit-auth` but
// not full admin. The target's grants come from the domains' `getGrantPermissions`, which read the
// same grants the permission is built from, so a role held only through an identity group, and an
// additional privilege carrying no role slug at all, are each bounded like a direct role.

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
    secretsPermissionService: {
      getProjectPermissionWithFolderGrants: () =>
        Promise.resolve(
          Object.assign(actorPermissionOf(actorPermission), { project: { type: ProjectType.SecretManager } })
        ),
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

describe("assertIdentityAuthAccessAllowed", () => {
  describe("organization-level identity", () => {
    test("an admin actor may configure a member identity's auth", async () => {
      await expect(runBoundary({ actorPermission: orgAdmin, targetPermissions: [orgMember] })).resolves.toBeUndefined();
    });

    test("an edit-auth-only actor may not configure an admin identity's auth", async () => {
      await expect(
        runBoundary({ actorPermission: orgEditAuthOnly, targetPermissions: [orgAdmin] })
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    });

    test("every role the target holds is bounded, not just the first", async () => {
      await expect(
        runBoundary({ actorPermission: orgAdmin, targetPermissions: [orgMember, orgAdmin] })
      ).resolves.toBeUndefined();
      await expect(
        runBoundary({ actorPermission: orgEditAuthOnly, targetPermissions: [orgEditAuthOnly, orgAdmin] })
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    });

    test("the target's roles are resolved in organization scope", async () => {
      const scopeCalls: TScopeCall[] = [];
      await runBoundary({ actorPermission: orgAdmin, targetPermissions: [orgMember], scopeCalls });
      expect(scopeCalls).toEqual([{ scope: AccessScope.Organization, orgId: "org-1" }]);
    });

    // `actorId` in the DTO is the caller, so passing it here instead of the target would compare the
    // caller against itself and pass every time. Nothing else in this file would notice.
    test("the roles resolved are the target's, not the caller's", async () => {
      const principals: TPrincipal[] = [];
      await runBoundary({ actorPermission: orgAdmin, targetPermissions: [orgMember], principals });
      expect(principals).toEqual([{ actorId: "identity-1", actorType: ActorType.IDENTITY }]);
    });

    test("holding the action is sufficient under the new privilege system", async () => {
      await expect(
        runBoundary({
          shouldUseNewPrivilegeSystem: true,
          actorPermission: orgEditAuthOnly,
          targetPermissions: [orgAdmin]
        })
      ).resolves.toBeUndefined();
      await expect(
        runBoundary({ shouldUseNewPrivilegeSystem: true, actorPermission: orgMember, targetPermissions: [orgMember] })
      ).rejects.toThrow(PermissionDeniedError);
    });

    test("the target is not looked up at all under the new privilege system", async () => {
      const scopeCalls: TScopeCall[] = [];
      const roleLookups: string[] = [];
      await runBoundary({
        shouldUseNewPrivilegeSystem: true,
        actorPermission: orgEditAuthOnly,
        targetPermissions: [orgAdmin],
        scopeCalls,
        roleLookups
      });
      expect(scopeCalls).toEqual([]);
      expect(roleLookups).toEqual([]);
    });
  });

  describe("project-level identity", () => {
    test("an admin actor may configure a member identity's auth", async () => {
      await expect(
        runBoundary({ actorPermission: projectAdmin, targetPermissions: [projectMember], projectId: "project-1" })
      ).resolves.toBeUndefined();
    });

    test("an edit-auth-only actor may not configure an admin identity's auth", async () => {
      await expect(
        runBoundary({ actorPermission: projectEditAuthOnly, targetPermissions: [projectAdmin], projectId: "project-1" })
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    });

    test("the target's roles are resolved in project scope", async () => {
      const scopeCalls: TScopeCall[] = [];
      await runBoundary({
        actorPermission: projectAdmin,
        targetPermissions: [projectMember],
        projectId: "project-1",
        scopeCalls
      });
      expect(scopeCalls).toEqual([{ scope: AccessScope.Project, orgId: "org-1", projectId: "project-1" }]);
    });

    test("the roles resolved are the target's, not the caller's", async () => {
      const principals: TPrincipal[] = [];
      await runBoundary({
        actorPermission: projectAdmin,
        targetPermissions: [projectMember],
        projectId: "project-1",
        principals
      });
      expect(principals).toEqual([{ actorId: "identity-1", actorType: ActorType.IDENTITY }]);
    });

    test("holding the action is sufficient under the new privilege system", async () => {
      await expect(
        runBoundary({
          shouldUseNewPrivilegeSystem: true,
          actorPermission: projectEditAuthOnly,
          targetPermissions: [projectAdmin],
          projectId: "project-1"
        })
      ).resolves.toBeUndefined();
      await expect(
        runBoundary({
          shouldUseNewPrivilegeSystem: true,
          actorPermission: projectMember,
          targetPermissions: [projectMember],
          projectId: "project-1"
        })
      ).rejects.toThrow(PermissionDeniedError);
    });

    test("the target is not looked up at all under the new privilege system", async () => {
      const scopeCalls: TScopeCall[] = [];
      const roleLookups: string[] = [];
      await runBoundary({
        shouldUseNewPrivilegeSystem: true,
        actorPermission: projectEditAuthOnly,
        targetPermissions: [projectAdmin],
        projectId: "project-1",
        scopeCalls,
        roleLookups
      });
      expect(scopeCalls).toEqual([]);
      expect(roleLookups).toEqual([]);
    });
  });

  // the legacy boundary only compares grants, so covering the target isn't enough. the scary case is a
  // no-access org identity that's admin in projects: no org grants, so anyone could mint it a credential
  describe("the action is required on the legacy privilege system too", () => {
    test("covering an org identity's grants does not stand in for the action", async () => {
      await expect(
        runBoundary({
          actorPermission: orgMember,
          targetPermissions: [noAccess],
          action: OrgPermissionIdentityActions.CreateToken
        })
      ).rejects.toThrow(PermissionDeniedError);
      await expect(runBoundary({ actorPermission: orgMember, targetPermissions: [orgMember] })).rejects.toThrow(
        PermissionDeniedError
      );
    });

    test("covering a project identity's grants does not stand in for the action", async () => {
      await expect(
        runBoundary({ actorPermission: projectMember, targetPermissions: [noAccess], projectId: "project-1" })
      ).rejects.toThrow(PermissionDeniedError);
    });

    test("a project grant scoped to another identity does not cover this one", async () => {
      await expect(
        runBoundary({
          actorPermission: projectEditAuthOnOtherIdentity,
          targetPermissions: [noAccess],
          projectId: "project-1"
        })
      ).rejects.toThrow(PermissionDeniedError);
    });
  });

  describe("credential issuance", () => {
    test("a create-token-only actor may not mint a credential for an admin identity", async () => {
      await expect(
        runBoundary({
          actorPermission: projectCreateTokenOnly,
          targetPermissions: [projectAdmin],
          projectId: "project-1",
          action: OrgPermissionIdentityActions.CreateToken
        })
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
      await expect(
        runBoundary({
          actorPermission: orgCreateTokenOnly,
          targetPermissions: [orgAdmin],
          action: OrgPermissionIdentityActions.CreateToken
        })
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    });

    test("an admin actor may mint a credential for a member identity", async () => {
      await expect(
        runBoundary({
          actorPermission: projectAdmin,
          targetPermissions: [projectMember],
          projectId: "project-1",
          action: OrgPermissionIdentityActions.CreateToken
        })
      ).resolves.toBeUndefined();
      await expect(
        runBoundary({
          actorPermission: orgAdmin,
          targetPermissions: [orgMember],
          action: OrgPermissionIdentityActions.CreateToken
        })
      ).resolves.toBeUndefined();
    });
  });
});

describe("an Agent Vault project", () => {
  const runAgentVault = async ({
    callerIsAdmin,
    targetIsAdmin
  }: {
    callerIsAdmin: boolean;
    targetIsAdmin: boolean;
  }) => {
    const getActorGrants = vi.fn().mockResolvedValue({
      hasActiveRole: (slug: string) => targetIsAdmin && slug === ProjectMembershipRole.Admin
    });
    const deps = {
      secretsPermissionService: {
        getProjectPermissionWithFolderGrants: vi.fn().mockResolvedValue(
          Object.assign(ActorPermission.of({ rules: projectAdmin.rules as never, usesNewPrivilegeSystem: true }), {
            project: { type: ProjectType.AgentVault },
            hasRole: ({ slug }: { slug: string }) => callerIsAdmin && slug === ProjectMembershipRole.Admin
          })
        )
      },
      actorGrantsService: { getActorGrants }
    } as unknown as Parameters<typeof assertIdentityAuthAccessAllowed>[0];
    const run = () =>
      assertIdentityAuthAccessAllowed(deps, {
        identityId: "identity-1",
        identityName: "identity-1",
        orgId: "org-1",
        projectId: "project-1",
        action: OrgPermissionIdentityActions.EditAuth,
        baseMessage: "Failed to edit the identity's auth",
        actor: {
          principal: { type: ActorType.USER, id: "user-1" },
          org: { id: "org-1", shouldUseNewPrivilegeSystem: true }
        } as unknown as TActorContext
      });
    return { run, getActorGrants };
  };

  test("should refuse a non-admin who can edit auth when the identity holds Admin", async () => {
    // Setup
    const { run } = await runAgentVault({ callerIsAdmin: false, targetIsAdmin: true });

    // Act & Assert
    await expect(run()).rejects.toThrow(
      "Only an Agent Vault admin can manage the credentials or authentication of a machine identity that has the Admin role."
    );
  });

  test("should let a non-admin who can edit auth manage an identity without Admin", async () => {
    // Setup
    const { run } = await runAgentVault({ callerIsAdmin: false, targetIsAdmin: false });

    // Act & Assert
    await expect(run()).resolves.toBeUndefined();
  });

  test("should let an admin manage an admin identity without reading its grants", async () => {
    // Setup
    const { run, getActorGrants } = await runAgentVault({ callerIsAdmin: true, targetIsAdmin: true });

    // Act
    await run();

    // Assert
    expect(getActorGrants).not.toHaveBeenCalled();
  });
});
