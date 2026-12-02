import { randomUUID } from "node:crypto";

import { AccessScope } from "@app/db/schemas";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { Role } from "../../models/role";
import { buildAccessControl } from "../../testing/build-access-control";
import { InMemoryGrantStore } from "../../testing/in-memory-grant-store";
import { InMemoryRoleStore } from "../../testing/in-memory-role-store";
import { TRoleOwner } from "../dependencies";
import { RoleService } from "./service";

// A replica that still serves a role as it was before a write, until the read asks for the primary.
class LaggingReplicaRoleStore extends InMemoryRoleStore {
  private readonly stale = new Map<string, Role>();

  freeze(role: Role): void {
    this.stale.set(role.id, Role.restore(structuredClone(role.toJSON())));
  }

  async findById(owner: TRoleOwner, id: string, options?: TReadOptions) {
    const stale = this.stale.get(id);
    if (stale && options?.readFrom !== ReadFrom.Primary) return Role.restore(structuredClone(stale.toJSON()));
    return super.findById(owner, id);
  }
}

const BUILT_IN = ["admin", "member"];
const readSecrets = [{ subject: "secrets", action: ["read"] }];

describe("RoleService custom role management", () => {
  test("should keep rules a write just removed when a later rename reads a lagging replica", async () => {
    // Setup
    const grantStore = new InMemoryGrantStore();
    const roleStore = new LaggingReplicaRoleStore(grantStore);
    const roleService = new RoleService(grantStore, roleStore);
    const owner = { orgId: randomUUID() };
    const role = await roleService.createRole({ owner, name: "Biller", slug: "biller", rules: readSecrets });
    roleStore.freeze(role);
    await roleService.updateRole({ owner, roleId: role.id, changes: { rules: [] } });

    // Action
    const renamed = await roleService.updateRole({ owner, roleId: role.id, changes: { name: "Renamed" } });

    // Assert
    expect(renamed.unpackedRules()).toEqual([]);
    expect(renamed.name).toBe("Renamed");
  });

  test("should store a new role that resolves for its owner only, with its rules unpacked on the way out", async () => {
    // Setup
    const { roleService } = buildAccessControl();
    const orgId = randomUUID();

    // Action
    const role = await roleService.createRole({ owner: { orgId }, name: "Biller", slug: "biller", rules: readSecrets });

    // Assert
    expect(role.unpackedRules()).toEqual([expect.objectContaining(readSecrets[0])]);
    const [resolved] = await roleService.resolveRoles({ owner: { orgId }, slugs: ["biller"], builtInSlugs: BUILT_IN });
    expect(resolved.role?.id).toBe(role.id);
    expect(resolved.grant.isCustom()).toBe(true);
    expect(await roleService.findRoleBySlug({ orgId: randomUUID() }, "biller")).toBeNull();
  });

  test("should refuse a slug the owner already uses, while another owner may take it", async () => {
    // Setup
    const { roleService } = buildAccessControl();
    const orgId = randomUUID();
    await roleService.createRole({ owner: { orgId }, name: "Biller", slug: "biller", rules: [] });

    // Action
    const again = roleService.createRole({ owner: { orgId }, name: "Other", slug: "biller", rules: [] });
    const elsewhere = await roleService.createRole({
      owner: { orgId: randomUUID() },
      name: "Biller",
      slug: "biller",
      rules: []
    });

    // Assert
    await expect(again).rejects.toThrow(new RuleViolationError({ message: "Role with biller already exists" }));
    expect(elsewhere.slug).toBe("biller");
  });

  test("should refuse rules that template anything but the identity's attributes", async () => {
    // Setup
    const { roleService } = buildAccessControl();
    const owner = { orgId: randomUUID() };

    // Action
    const result = roleService.createRole({
      owner,
      name: "Sneaky",
      slug: "sneaky",
      rules: [{ subject: "secrets", action: ["read"], conditions: { environment: "{{ user.email }}" } }]
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Template sanitization failed: Role Creation" })
    );
    expect(await roleService.listRoles(owner)).toEqual([]);
  });

  test("should change only the fields given and refuse taking another role's slug", async () => {
    // Setup
    const { roleService } = buildAccessControl();
    const owner = { orgId: randomUUID() };
    const biller = await roleService.createRole({ owner, name: "Biller", slug: "biller", rules: readSecrets });
    await roleService.createRole({ owner, name: "Auditor", slug: "auditor", rules: [] });

    // Action
    const renamed = await roleService.updateRole({ owner, roleId: biller.id, changes: { name: "Billing" } });
    const taken = await roleService
      .updateRole({ owner, roleId: biller.id, changes: { slug: "auditor" } })
      .catch((error: unknown) => error);

    // Assert
    expect(renamed.toJSON()).toMatchObject({ name: "Billing", slug: "biller" });
    expect(renamed.unpackedRules()).toEqual([expect.objectContaining(readSecrets[0])]);
    expect(taken).toEqual(new RuleViolationError({ message: "Role with auditor already exists" }));
  });

  test("should answer another owner's role as not found", async () => {
    // Setup
    const { roleService } = buildAccessControl();
    const role = await roleService.createRole({ owner: { orgId: randomUUID() }, name: "B", slug: "b", rules: [] });

    // Action
    const update = roleService.updateRole({ owner: { orgId: randomUUID() }, roleId: role.id, changes: { name: "C" } });
    const remove = roleService.deleteRole({ owner: { orgId: randomUUID() }, roleId: role.id });

    // Assert
    await expect(update).rejects.toThrow(new EntityNotFoundError({ message: `Role with ${role.id} not found` }));
    await expect(remove).rejects.toThrow(new EntityNotFoundError({ message: `Role with ${role.id} not found` }));
  });

  test("should refuse deleting a role still assigned, counting the assignments, and keep it", async () => {
    // Setup
    const { roleService, seed } = buildAccessControl();
    const orgId = randomUUID();
    const role = await roleService.createRole({ owner: { orgId }, name: "B", slug: "b", rules: [] });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: randomUUID() },
      roles: [{ role: "custom", customRoleId: role.id }]
    });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: randomUUID() },
      roles: [{ role: "custom", customRoleId: role.id }]
    });

    // Action
    const result = roleService.deleteRole({ owner: { orgId }, roleId: role.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Role is assigned to 2 identity memberships. Re-assign membership roles to delete this role."
      })
    );
    expect(await roleService.findRoleById({ orgId }, role.id)).not.toBeNull();
  });

  test("should delete an unassigned role and return it as it was", async () => {
    // Setup
    const { roleService } = buildAccessControl();
    const owner = { orgId: randomUUID() };
    const role = await roleService.createRole({ owner, name: "B", slug: "b", rules: readSecrets });

    // Action
    const deleted = await roleService.deleteRole({ owner, roleId: role.id });

    // Assert
    expect(deleted.toJSON()).toMatchObject({ id: role.id, slug: "b" });
    expect(await roleService.listRoles(owner)).toEqual([]);
  });
});
