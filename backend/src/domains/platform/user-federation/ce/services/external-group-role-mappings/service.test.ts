import { createMongoAbility, MongoAbility } from "@casl/ability";

import { OrgMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  PERMISSION_BOUNDARY_ERROR_NAME,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { ActorPermission, Permission, Role } from "@app/domains/platform/access-control/ce/module";
import {
  orgAdminPermissions,
  orgMemberPermissions,
  orgNoAccessPermissions,
  OrgPermissionActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";

import { ExternalGroupRoleMappings } from "../../models/external-group-role-mappings";
import { buildUserFederation } from "../../testing/build-user-federation";

// SCIM applies a stored mapping to newly provisioned members with no user in the loop, so saving a
// mapping is the grant. `scim:edit` alone must not let an editor hand out roles beyond their reach.

const ORG_ID = "org-id";
const highRole = Role.create({ owner: { orgId: ORG_ID }, name: "High", slug: "high", rules: [] });

const admin = createMongoAbility<MongoAbility>(orgAdminPermissions);
const member = createMongoAbility<MongoAbility>(orgMemberPermissions);
const noAccess = createMongoAbility<MongoAbility>(orgNoAccessPermissions);
const high = createMongoAbility<MongoAbility>(orgAdminPermissions);

const scimEditor = createMongoAbility<MongoAbility>([
  { action: [OrgPermissionActions.Read, OrgPermissionActions.Edit], subject: OrgPermissionSubjects.Scim }
]);

const scimEditorWithGrant = createMongoAbility<MongoAbility>([
  { action: [OrgPermissionActions.Read, OrgPermissionActions.Edit], subject: OrgPermissionSubjects.Scim },
  { action: [OrgPermissionMemberActions.GrantPrivileges], subject: OrgPermissionSubjects.Member }
]);

const scimReaderOnly = createMongoAbility<MongoAbility>([
  { action: [OrgPermissionActions.Read], subject: OrgPermissionSubjects.Scim }
]);

type TStoredMapping = { groupName: string; role: string; roleId?: string | null };

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const setup = async ({
  actorPermission,
  shouldUseNewPrivilegeSystem = true,
  currentMappings = [],
  existingCustomRoles = [highRole],
  rbac = true
}: {
  actorPermission: MongoAbility;
  shouldUseNewPrivilegeSystem?: boolean;
  currentMappings?: TStoredMapping[];
  existingCustomRoles?: Role[];
  rbac?: boolean;
}) => {
  const abilityByRole: Record<string, { permission: MongoAbility; role?: { slug: string } }> = {
    [OrgMembershipRole.Admin]: { permission: admin },
    [OrgMembershipRole.Member]: { permission: member },
    [OrgMembershipRole.NoAccess]: { permission: noAccess },
    [highRole.slug]: { permission: high, role: { slug: highRole.slug } }
  };
  const roleLookups: string[][] = [];
  const federation = buildUserFederation({ roleService: { listRoles: async () => existingCustomRoles } });
  federation.licenseService.setPlan(ORG_ID, { rbac });
  federation.orgPermissionService.getOrgPermission = async () =>
    ActorPermission.of({ rules: actorPermission.rules, usesNewPrivilegeSystem: shouldUseNewPrivilegeSystem }) as never;
  federation.orgPermissionService.getOrgPermissionByRoles = async ({ roles }) => {
    roleLookups.push(roles);
    return roles.map((role) => ({
      permission: Permission.fromRules({ rules: abilityByRole[role].permission.rules }) as never,
      role: abilityByRole[role].role as never
    }));
  };
  if (currentMappings.length) {
    await federation.externalGroupRoleMappingStore.replace({
      current: ExternalGroupRoleMappings.restore({ orgId: ORG_ID, mappings: [] }),
      next: ExternalGroupRoleMappings.create({
        orgId: ORG_ID,
        mappings: currentMappings.map(({ groupName, role, roleId }) => ({ groupName, role, roleId: roleId ?? null }))
      })
    });
  }
  const stored = async () =>
    (await federation.externalGroupRoleMappingStore.findByOrgId(ORG_ID)).mappings.sort((a, b) =>
      a.groupName.localeCompare(b.groupName)
    );
  const run = (mappings: { groupName: string; roleSlug: string }[]) =>
    federation.externalGroupRoleMappingsService.replace({ actor, mappings });
  return { ...federation, roleLookups, stored, run };
};

const BOTH_SYSTEMS = [true, false];

describe("ExternalGroupRoleMappingsService.replace privilege boundary", () => {
  test("the editor holds scim:edit, so the plain permission check is not what rejects it", () => {
    // Setup, action and assert
    expect(scimEditor.can(OrgPermissionActions.Edit, OrgPermissionSubjects.Scim)).toBe(true);
  });

  test("a group mapped twice in one request is a 400, not a unique-index 500", async () => {
    // Setup
    const { run, stored } = await setup({ actorPermission: admin });

    // Action
    const result = run([
      { groupName: "g", roleSlug: OrgMembershipRole.NoAccess },
      { groupName: "g", roleSlug: OrgMembershipRole.NoAccess }
    ]);

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    expect(await stored()).toEqual([]);
  });

  test.each(BOTH_SYSTEMS)(
    "a limited editor can resubmit an admin mapping unchanged (new privilege system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      // Setup
      const { run, roleLookups, stored } = await setup({
        actorPermission: scimEditor,
        shouldUseNewPrivilegeSystem,
        currentMappings: [
          { groupName: "admins", role: OrgMembershipRole.Admin },
          { groupName: "highs", role: OrgMembershipRole.Custom, roleId: highRole.id }
        ]
      });

      // Action
      await run([
        { groupName: "admins", roleSlug: OrgMembershipRole.Admin },
        { groupName: "highs", roleSlug: highRole.slug },
        { groupName: "nobody", roleSlug: OrgMembershipRole.NoAccess }
      ]);

      // Assert
      expect(roleLookups).toEqual([]);
      expect((await stored()).map(({ groupName }) => groupName)).toEqual(["admins", "highs", "nobody"]);
    }
  );

  test.each(BOTH_SYSTEMS)(
    "a limited editor cannot add an admin mapping (new privilege system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      // Setup
      const { run, stored } = await setup({ actorPermission: scimEditor, shouldUseNewPrivilegeSystem });

      // Action
      const result = run([{ groupName: "admins", roleSlug: OrgMembershipRole.Admin }]);

      // Assert
      await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
      await expect(result).rejects.toThrow("Failed to map group 'admins' to role 'admin'");
      expect(await stored()).toEqual([]);
    }
  );

  test.each(BOTH_SYSTEMS)(
    "a limited editor cannot remove an admin mapping (new privilege system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      // Setup
      const { run, stored } = await setup({
        actorPermission: scimEditor,
        shouldUseNewPrivilegeSystem,
        currentMappings: [{ groupName: "admins", role: OrgMembershipRole.Admin }]
      });

      // Action
      const result = run([]);

      // Assert
      await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
      await expect(result).rejects.toThrow(
        "Failed to change the role mapping for group 'admins', which maps to role 'admin'"
      );
      expect(await stored()).toHaveLength(1);
    }
  );

  test.each(BOTH_SYSTEMS)(
    "a limited editor cannot downgrade an admin mapping to no-access (new privilege system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      // Setup
      const { run } = await setup({
        actorPermission: scimEditor,
        shouldUseNewPrivilegeSystem,
        currentMappings: [{ groupName: "admins", role: OrgMembershipRole.Admin }]
      });

      // Action
      const result = run([{ groupName: "admins", roleSlug: OrgMembershipRole.NoAccess }]);

      // Assert
      await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    }
  );

  test("a replaced custom-role mapping is bounded by the role its id resolves to", async () => {
    // Setup
    const { run, roleLookups } = await setup({
      actorPermission: scimEditor,
      shouldUseNewPrivilegeSystem: false,
      currentMappings: [{ groupName: "highs", role: OrgMembershipRole.Custom, roleId: highRole.id }]
    });

    // Action
    const result = run([]);

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(roleLookups).toEqual([[highRole.slug]]);
  });

  test("a replaced mapping whose custom role no longer exists is skipped", async () => {
    // Setup
    const { run, roleLookups, stored } = await setup({
      actorPermission: scimEditor,
      shouldUseNewPrivilegeSystem: false,
      currentMappings: [{ groupName: "orphan", role: OrgMembershipRole.Custom, roleId: "deleted-role-id" }],
      existingCustomRoles: []
    });

    // Action
    await run([]);

    // Assert
    expect(roleLookups).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  test("on the new system, member:grant-privileges is the authority to map to admin", async () => {
    // Setup
    const { run, stored } = await setup({ actorPermission: scimEditorWithGrant, shouldUseNewPrivilegeSystem: true });

    // Action
    await run([{ groupName: "admins", roleSlug: OrgMembershipRole.Admin }]);

    // Assert
    expect(await stored()).toEqual([{ groupName: "admins", role: OrgMembershipRole.Admin, roleId: null }]);
  });

  test("on the legacy system, grant-privileges alone does not outrank admin", async () => {
    // Setup
    const { run } = await setup({ actorPermission: scimEditorWithGrant, shouldUseNewPrivilegeSystem: false });

    // Action
    const result = run([{ groupName: "admins", roleSlug: OrgMembershipRole.Admin }]);

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test.each(BOTH_SYSTEMS)(
    "an admin can add, change and remove admin mappings (new privilege system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      // Setup
      const { run, stored } = await setup({
        actorPermission: admin,
        shouldUseNewPrivilegeSystem,
        currentMappings: [{ groupName: "admins", role: OrgMembershipRole.Admin }]
      });

      // Action
      const saved = await run([
        { groupName: "admins", roleSlug: OrgMembershipRole.Member },
        { groupName: "highs", roleSlug: highRole.slug }
      ]);

      // Assert
      expect(saved.map(({ groupName }) => groupName).sort()).toEqual(["admins", "highs"]);
      expect(await stored()).toEqual([
        { groupName: "admins", role: OrgMembershipRole.Member, roleId: null },
        { groupName: "highs", role: OrgMembershipRole.Custom, roleId: highRole.id }
      ]);
    }
  );

  // The write re-reads under a lock and refuses when the rows moved, so a save made between the checks and the
  // write must not be overwritten.
  test("refuses the write when the mappings changed after the boundary was checked", async () => {
    // Setup
    const federation = await setup({
      actorPermission: admin,
      currentMappings: [{ groupName: "admins", role: OrgMembershipRole.Admin }]
    });
    const { externalGroupRoleMappingStore } = federation;
    const findByOrgId = externalGroupRoleMappingStore.findByOrgId.bind(externalGroupRoleMappingStore);
    let reads = 0;
    externalGroupRoleMappingStore.findByOrgId = async (orgId) => {
      const found = await findByOrgId(orgId);
      reads += 1;
      if (reads === 1) {
        await externalGroupRoleMappingStore.replace({
          current: found,
          next: ExternalGroupRoleMappings.create({
            orgId,
            mappings: [{ groupName: "admins", role: OrgMembershipRole.Member, roleId: null }]
          })
        });
      }
      return found;
    };

    // Action
    const result = federation.run([{ groupName: "admins", roleSlug: OrgMembershipRole.NoAccess }]);

    // Assert
    await expect(result).rejects.toThrow(StateConflictError);
    expect(await federation.stored()).toEqual([{ groupName: "admins", role: OrgMembershipRole.Member, roleId: null }]);
  });

  // A replica read here would lag the write's primary re-read and 409 a save nobody raced.
  test("reads the snapshot from the primary the write re-checks against", async () => {
    // Setup
    const federation = await setup({ actorPermission: admin });
    const { externalGroupRoleMappingStore } = federation;
    const findByOrgId = externalGroupRoleMappingStore.findByOrgId.bind(externalGroupRoleMappingStore);
    const readOptions: unknown[] = [];
    Object.assign(externalGroupRoleMappingStore, {
      findByOrgId: async (orgId: string, options: TReadOptions) => {
        readOptions.push(options);
        return findByOrgId(orgId);
      }
    });

    // Action
    await federation.run([{ groupName: "g", roleSlug: OrgMembershipRole.NoAccess }]);

    // Assert
    expect(readOptions[0]).toEqual({ readFrom: ReadFrom.Primary });
  });
});

describe("ExternalGroupRoleMappingsService.replace", () => {
  test("refuses a custom role without the RBAC plan", async () => {
    // Setup
    const { run } = await setup({ actorPermission: admin, rbac: false });

    // Action
    const result = run([{ groupName: "highs", roleSlug: highRole.slug }]);

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to set group organization role mapping due to plan RBAC restriction. Upgrade plan to set custom role mapping."
    );
  });

  test("refuses a custom role the org does not have", async () => {
    // Setup
    const { run } = await setup({ actorPermission: admin });

    // Action
    const result = run([{ groupName: "g", roleSlug: "missing" }]);

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Custom role missing not found." }));
  });

  test("refuses an actor without scim:edit", async () => {
    // Setup
    const { run } = await setup({ actorPermission: scimReaderOnly });

    // Action
    const result = run([]);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("ExternalGroupRoleMappingsService.list", () => {
  test("returns the org's mappings", async () => {
    // Setup
    const { externalGroupRoleMappingsService } = await setup({
      actorPermission: scimReaderOnly,
      currentMappings: [{ groupName: "admins", role: OrgMembershipRole.Admin }]
    });

    // Action
    const mappings = await externalGroupRoleMappingsService.list(actor);

    // Assert
    expect(mappings).toEqual([
      expect.objectContaining({ orgId: ORG_ID, groupName: "admins", role: OrgMembershipRole.Admin, roleId: null })
    ]);
  });

  test("refuses an actor without scim:read", async () => {
    // Setup
    const { externalGroupRoleMappingsService } = await setup({ actorPermission: member });

    // Action
    const result = externalGroupRoleMappingsService.list(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("ExternalGroupRoleMappingsService.isRoleMapped", () => {
  test("is true only for a role one of the org's groups maps to", async () => {
    // Setup
    const { externalGroupRoleMappingsService } = await setup({
      actorPermission: member,
      currentMappings: [{ groupName: "engineers", role: highRole.slug, roleId: highRole.id }]
    });

    // Action
    const mapped = await externalGroupRoleMappingsService.isRoleMapped({ orgId: ORG_ID, roleId: highRole.id });
    const unmapped = await externalGroupRoleMappingsService.isRoleMapped({ orgId: ORG_ID, roleId: "other-role" });
    const otherOrg = await externalGroupRoleMappingsService.isRoleMapped({ orgId: "other-org", roleId: highRole.id });

    // Assert
    expect([mapped, unmapped, otherOrg]).toEqual([true, false, false]);
  });
});
