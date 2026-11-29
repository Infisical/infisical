import { createMongoAbility, MongoAbility } from "@casl/ability";
import { vi } from "vitest";

import { OrgMembershipRole } from "@app/db/schemas";
import { PERMISSION_BOUNDARY_ERROR_NAME } from "@app/domains/lib/errors";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  orgAdminPermissions,
  orgMemberPermissions,
  orgNoAccessPermissions,
  OrgPermissionGroupActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";

import { groupServiceFactory } from "./group-service";

// deleteGroup bounds the delete against the role the group holds. Creating and updating groups moved to
// Organizations (OrgGroupService), whose tests cover their boundaries.

const ORG_ID = "org-id";
const GROUP_ID = "group-id";

const admin = createMongoAbility<MongoAbility>(orgAdminPermissions);
const member = createMongoAbility<MongoAbility>(orgMemberPermissions);
const noAccess = createMongoAbility<MongoAbility>(orgNoAccessPermissions);

const groupDeleterOnly = createMongoAbility<MongoAbility>([
  {
    action: [
      OrgPermissionGroupActions.Read,
      OrgPermissionGroupActions.Edit,
      OrgPermissionGroupActions.Delete,
      OrgPermissionGroupActions.GrantPrivileges
    ],
    subject: OrgPermissionSubjects.Groups
  }
]);

const createDelete = ({
  actorPermission,
  shouldUseNewPrivilegeSystem,
  currentRole = OrgMembershipRole.Admin
}: {
  actorPermission: MongoAbility;
  shouldUseNewPrivilegeSystem: boolean;
  currentRole?: string;
}) => {
  const abilityByRole: Record<string, MongoAbility> = {
    [OrgMembershipRole.Admin]: admin,
    [OrgMembershipRole.Member]: member,
    [OrgMembershipRole.NoAccess]: noAccess
  };

  const service = groupServiceFactory({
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
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { groups: true }),
    groupDAL: { transaction: vi.fn() } as never,
    membershipGroupDAL: {
      getGroupById: vi.fn().mockResolvedValue({
        group: { id: GROUP_ID, orgId: ORG_ID, name: "the-group" },
        roles: [{ role: currentRole }]
      })
    } as never
  } as never);

  const actor = {
    actor: {
      principal: { type: "user", id: "actor-id" },
      org: { id: ORG_ID, rootOrgId: ORG_ID, shouldUseNewPrivilegeSystem }
    }
  };

  return { remove: () => service.deleteGroup({ id: GROUP_ID, ...actor } as never) };
};

// deleteGroup runs on past the boundary into the teardown this harness does not stand up, so the
// pass-through cases assert only that the boundary is not what stopped them.
const expectNoBoundaryError = async (fn: () => Promise<unknown>) => {
  await fn().catch((err: unknown) => {
    expect((err as Error).name).not.toBe(PERMISSION_BOUNDARY_ERROR_NAME);
  });
};

describe("deleteGroup privilege boundary", () => {
  test("on the legacy system, a weaker actor cannot delete an Admin-role group", async () => {
    const { remove } = createDelete({ actorPermission: groupDeleterOnly, shouldUseNewPrivilegeSystem: false });

    await expect(remove()).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("deleting a group nothing outranks the actor on clears the boundary", async () => {
    const { remove } = createDelete({
      actorPermission: groupDeleterOnly,
      shouldUseNewPrivilegeSystem: false,
      currentRole: OrgMembershipRole.NoAccess
    });

    await expectNoBoundaryError(remove);
  });

  test("an admin actor clears the delete boundary", async () => {
    const { remove } = createDelete({ actorPermission: admin, shouldUseNewPrivilegeSystem: false });

    await expectNoBoundaryError(remove);
  });
});
