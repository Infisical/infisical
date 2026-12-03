import { createMongoAbility, MongoAbility } from "@casl/ability";
import { vi } from "vitest";

import { AccessScope } from "@app/db/schemas";
import { PERMISSION_BOUNDARY_ERROR_NAME } from "@app/domains/lib/errors";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  orgAdminPermissions,
  orgMemberPermissions,
  orgNoAccessPermissions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";

import { newOrgMembershipUserFactory } from "./org-membership-user-factory";

// The org update guard bounds a role change against the roles the target already holds, since a
// downgrade strips privileges as effectively as a removal does. Both systems reject, for different
// reasons: the legacy one compares privilege levels, the new one asks for member:grant-privileges,
// which is deliberately not implied by the member:edit the guard's own throwUnlessCan requires.

const ORG_ID = "org-id";
const TARGET_USER_ID = "target-user-id";

const admin = createMongoAbility<MongoAbility>(orgAdminPermissions);
const member = createMongoAbility<MongoAbility>(orgMemberPermissions);

// Exactly the grant the guard's throwUnlessCan demands, and nothing more: weaker than the target,
// so the boundary is the only thing left that can reject it.
const memberEditorOnly = createMongoAbility<MongoAbility>([
  { action: [OrgPermissionMemberActions.Read, OrgPermissionMemberActions.Edit], subject: OrgPermissionSubjects.Member }
]);

// Still weaker than an Admin target, but now holding the action the new system asks for. This is the
// pair that separates the two systems: the privilege comparison still rejects it, the action does not.
const memberPrivilegeGranter = createMongoAbility<MongoAbility>([
  {
    action: [
      OrgPermissionMemberActions.Read,
      OrgPermissionMemberActions.Edit,
      OrgPermissionMemberActions.GrantPrivileges
    ],
    subject: OrgPermissionSubjects.Member
  }
]);

// Exactly what the invite guard's throwUnlessCan demands, and nothing more.
const memberCreatorOnly = createMongoAbility<MongoAbility>([
  {
    action: [OrgPermissionMemberActions.Read, OrgPermissionMemberActions.Create],
    subject: OrgPermissionSubjects.Member
  }
]);

// The invite equivalent of memberPrivilegeGranter: create plus the action the new system asks for.
const memberCreatorGranter = createMongoAbility<MongoAbility>([
  {
    action: [
      OrgPermissionMemberActions.Read,
      OrgPermissionMemberActions.Create,
      OrgPermissionMemberActions.GrantPrivileges
    ],
    subject: OrgPermissionSubjects.Member
  }
]);

const createGuard = ({
  actorPermission,
  shouldUseNewPrivilegeSystem,
  targetRole = "admin",
  targetRoles,
  incomingRole = "member",
  data
}: {
  actorPermission: MongoAbility;
  shouldUseNewPrivilegeSystem: boolean;
  targetRole?: string;
  targetRoles?: string[];
  incomingRole?: string;
  data?: Record<string, unknown>;
}) => {
  const abilityByRole: Record<string, MongoAbility> = {
    admin,
    member,
    "no-access": createMongoAbility<MongoAbility>(orgNoAccessPermissions)
  };

  const factory = newOrgMembershipUserFactory({
    orgPermissionService: {
      getOrgPermission: vi.fn().mockResolvedValue(
        ActorPermission.of({
          rules: actorPermission.rules as never,
          usesNewPrivilegeSystem: shouldUseNewPrivilegeSystem
        })
      ),
      getOrgPermissionByRoles: vi
        .fn()
        .mockImplementation(({ roles }: { roles: string[] }) =>
          roles.map((role) => ({ permission: Permission.fromRules({ rules: abilityByRole[role].rules as never }) }))
        )
    } as never,
    orgDAL: {} as never,
    membershipUserDAL: {
      getUserById: vi.fn().mockResolvedValue({ roles: (targetRoles ?? [targetRole]).map((role) => ({ role })) })
    } as never,
    tokenService: {} as never,
    userDAL: {} as never,
    smtpService: {} as never,
    userGroupMembershipDAL: {} as never,
    licenseService: new FakeLicenseService(),
    instanceConfigService: new FakeInstanceConfigService(),
    emailDomainDAL: {} as never,
    oidcConfigDAL: {} as never,
    samlConfigDAL: {} as never,
    ldapConfigDAL: {} as never,
    orgInviteQuota: { admit: vi.fn(), getSeatPlan: vi.fn(), assertSeatsForInvites: vi.fn() }
  });

  return () =>
    factory.onUpdateMembershipUserGuard({
      actor: {
        principal: { type: "user", id: "actor-id" },
        org: { id: ORG_ID, rootOrgId: ORG_ID, shouldUseNewPrivilegeSystem }
      },
      scopeData: { scope: AccessScope.Organization, orgId: ORG_ID },
      selector: { userId: TARGET_USER_ID },
      data: data ?? { roles: [{ role: incomingRole, isTemporary: false }] }
    } as never);
};

describe("onUpdateMembershipUserGuard privilege boundary", () => {
  test("the actor holds member:edit, so the plain permission check is not what rejects it", () => {
    expect(memberEditorOnly.can(OrgPermissionMemberActions.Edit, OrgPermissionSubjects.Member)).toBe(true);
  });

  test("on the legacy system, a weaker actor cannot downgrade an Admin member", async () => {
    const guard = createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: false });

    await expect(guard()).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("on the new privilege system, the same actor and target are rejected too", async () => {
    const guard = createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: true });

    await expect(guard()).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("granting a role above the actor is rejected on both systems", async () => {
    await expect(
      createGuard({
        actorPermission: memberEditorOnly,
        shouldUseNewPrivilegeSystem: false,
        targetRole: "no-access",
        incomingRole: "admin"
      })()
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

    await expect(
      createGuard({
        actorPermission: memberEditorOnly,
        shouldUseNewPrivilegeSystem: true,
        targetRole: "no-access",
        incomingRole: "admin"
      })()
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("an admin actor is unaffected on either system", async () => {
    await expect(
      createGuard({ actorPermission: admin, shouldUseNewPrivilegeSystem: false })()
    ).resolves.toBeUndefined();
    await expect(createGuard({ actorPermission: admin, shouldUseNewPrivilegeSystem: true })()).resolves.toBeUndefined();
  });

  test("member:grant-privileges is what the new system keys on, and only the new system", async () => {
    // Same actor on both runs. The new system accepts it because it holds the action; the legacy
    // system still rejects it because holding an action says nothing about out-ranking an Admin.
    await expect(
      createGuard({ actorPermission: memberPrivilegeGranter, shouldUseNewPrivilegeSystem: true })()
    ).resolves.toBeUndefined();

    await expect(
      createGuard({ actorPermission: memberPrivilegeGranter, shouldUseNewPrivilegeSystem: false })()
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("it is the target's privileges that reject, not the actor being weak", async () => {
    // Same weak actor, but nothing on either side outranks it. The guard has to let this through, or
    // it would block every role change a non-admin can legitimately make.
    const guard = createGuard({
      actorPermission: memberEditorOnly,
      shouldUseNewPrivilegeSystem: false,
      targetRole: "no-access",
      incomingRole: "no-access"
    });

    await expect(guard()).resolves.toBeUndefined();
  });

  // The guard ran one boundary keyed on member:grant-privileges for every field on the route, so a
  // deactivation was gated on a role-assignment permission. Each operation now keys on the action
  // that describes it: activation is a member attribute and stays on member:edit, while metadata
  // needs grant-privileges because it feeds ABAC.
  describe("gating follows the operation being performed", () => {
    test("a metadata-only edit is bounded, because metadata drives ABAC", async () => {
      // Org member metadata is the {{identity.metadata.*}} source project policies interpolate, so
      // rewriting an Admin's metadata rewrites what their roles grant. member:edit must not reach it.
      const metadataOnly = { roles: [], metadata: [{ key: "team", value: "platform" }] };

      await expect(
        createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: false, data: metadataOnly })()
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

      await expect(
        createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: true, data: metadataOnly })()
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

      // grant-privileges is the action that reaches it, and only on the new system.
      await expect(
        createGuard({
          actorPermission: memberPrivilegeGranter,
          shouldUseNewPrivilegeSystem: true,
          data: metadataOnly
        })()
      ).resolves.toBeUndefined();
    });

    test("deactivation keys on member:edit, so the new system asks for nothing further", async () => {
      // Activation is a member attribute, not a privilege grant, so it stays on the action the
      // route's own throwUnlessCan already demanded. On the new system that boundary can only pass.
      const deactivate = { roles: [], isActive: false };

      await expect(
        createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: true, data: deactivate })()
      ).resolves.toBeUndefined();

      // Reactivating is the same operation in the other direction, and gated the same way.
      await expect(
        createGuard({
          actorPermission: memberEditorOnly,
          shouldUseNewPrivilegeSystem: true,
          data: { roles: [], isActive: true }
        })()
      ).resolves.toBeUndefined();

      // The same actor still cannot touch the target's roles.
      await expect(
        createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: true })()
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    });

    test("the legacy system still compares privilege levels, whatever the operation", async () => {
      // Holding member:edit buys the actor nothing here: it is still weaker than an Admin, so it
      // cannot cut off that Admin's access.
      await expect(
        createGuard({
          actorPermission: memberEditorOnly,
          shouldUseNewPrivilegeSystem: false,
          data: { roles: [], isActive: false }
        })()
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    });

    test("a target holding no roles is still bounded on the new system", async () => {
      // A membership whose roles have all expired resolves to an empty role set. The boundary still
      // runs against it, so a role change there asks for grant-privileges like any other.
      const roleChange = { roles: [{ role: "member", isTemporary: false }] };

      await expect(
        createGuard({
          actorPermission: memberEditorOnly,
          shouldUseNewPrivilegeSystem: true,
          targetRoles: [],
          data: roleChange
        })()
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

      await expect(
        createGuard({
          actorPermission: memberPrivilegeGranter,
          shouldUseNewPrivilegeSystem: true,
          targetRoles: [],
          data: roleChange
        })()
      ).resolves.toBeUndefined();
    });

    test("a role change and a deactivation in one request are gated separately", async () => {
      const both = { roles: [{ role: "member", isTemporary: false }], isActive: false };

      // member:edit carries the deactivation but not the role change, so the request is rejected
      // as a whole rather than partly applied.
      await expect(
        createGuard({ actorPermission: memberEditorOnly, shouldUseNewPrivilegeSystem: true, data: both })()
      ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

      await expect(
        createGuard({ actorPermission: memberPrivilegeGranter, shouldUseNewPrivilegeSystem: true, data: both })()
      ).resolves.toBeUndefined();
    });
  });
});

// An invite always carries a role, so create alone never gets the request through, except for
// no-access, which confers nothing and so cannot escalate anything. Unlike the update guard, the
// invite guard has no target to bound against, so the requested roles are all it checks.
describe("onCreateMembershipUserGuard privilege boundary", () => {
  const createInviteGuard = ({
    actorPermission,
    shouldUseNewPrivilegeSystem,
    incomingRoles = ["member"]
  }: {
    actorPermission: MongoAbility;
    shouldUseNewPrivilegeSystem: boolean;
    incomingRoles?: string[];
  }) => {
    const abilityByRole: Record<string, MongoAbility> = {
      admin,
      member,
      "no-access": createMongoAbility<MongoAbility>(orgNoAccessPermissions)
    };

    const factory = newOrgMembershipUserFactory({
      orgPermissionService: {
        getOrgPermission: vi.fn().mockResolvedValue(
          ActorPermission.of({
            rules: actorPermission.rules as never,
            usesNewPrivilegeSystem: shouldUseNewPrivilegeSystem
          })
        ),
        getOrgPermissionByRoles: vi
          .fn()
          .mockImplementation(({ roles }: { roles: string[] }) =>
            roles.map((role) => ({ permission: Permission.fromRules({ rules: abilityByRole[role].rules as never }) }))
          )
      } as never,
      orgDAL: {
        findById: vi
          .fn()
          .mockResolvedValue({ id: ORG_ID, shouldUseNewPrivilegeSystem, authEnforced: false, rootOrgId: null })
      } as never,
      licenseService: new FakeLicenseService(),
      instanceConfigService: new FakeInstanceConfigService(),
      membershipUserDAL: { find: vi.fn(), getUserById: vi.fn() } as never,
      tokenService: {} as never,
      userDAL: {} as never,
      smtpService: {} as never,
      userGroupMembershipDAL: {} as never,
      emailDomainDAL: { find: vi.fn().mockResolvedValue([]) } as never,
      oidcConfigDAL: {} as never,
      samlConfigDAL: {} as never,
      ldapConfigDAL: {} as never,
      orgInviteQuota: { admit: vi.fn(), getSeatPlan: vi.fn(), assertSeatsForInvites: vi.fn() }
    });

    return () =>
      factory.onCreateMembershipUserGuard(
        {
          actor: {
            principal: { type: "user", id: "actor-id" },
            org: { id: ORG_ID, rootOrgId: ORG_ID, shouldUseNewPrivilegeSystem }
          },
          scopeData: { scope: AccessScope.Organization, orgId: ORG_ID },
          data: { roles: incomingRoles.map((role) => ({ role, isTemporary: false })) }
        } as never,
        [{ id: "invitee-id", email: "invitee@example.com" }] as never,
        []
      );
  };

  test("member:create alone cannot invite with a real role on the new system", async () => {
    await expect(
      createInviteGuard({ actorPermission: memberCreatorOnly, shouldUseNewPrivilegeSystem: true })()
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

    await expect(
      createInviteGuard({ actorPermission: memberCreatorGranter, shouldUseNewPrivilegeSystem: true })()
    ).resolves.toBeUndefined();
  });

  test("inviting with no-access is exempt on both systems", async () => {
    // no-access resolves to an empty rule set, so there is nothing to escalate and nothing for
    // grant-privileges to protect. Requiring it would block the one invite that is provably harmless.
    await expect(
      createInviteGuard({
        actorPermission: memberCreatorOnly,
        shouldUseNewPrivilegeSystem: true,
        incomingRoles: ["no-access"]
      })()
    ).resolves.toBeUndefined();

    await expect(
      createInviteGuard({
        actorPermission: memberCreatorOnly,
        shouldUseNewPrivilegeSystem: false,
        incomingRoles: ["no-access"]
      })()
    ).resolves.toBeUndefined();
  });

  test("the exemption is per role, not a way past the boundary", async () => {
    // Pairing no-access with a real role must not launder the real one through.
    await expect(
      createInviteGuard({
        actorPermission: memberCreatorOnly,
        shouldUseNewPrivilegeSystem: true,
        incomingRoles: ["no-access", "admin"]
      })()
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

    await expect(
      createInviteGuard({
        actorPermission: memberCreatorOnly,
        shouldUseNewPrivilegeSystem: false,
        incomingRoles: ["no-access", "admin"]
      })()
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });
});
