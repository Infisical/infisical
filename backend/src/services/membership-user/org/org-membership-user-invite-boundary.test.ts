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

const ORG_ID = "org-id";

const admin = createMongoAbility<MongoAbility>(orgAdminPermissions);
const member = createMongoAbility<MongoAbility>(orgMemberPermissions);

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
