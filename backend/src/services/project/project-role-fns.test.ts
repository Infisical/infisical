import { ProjectType, TRoles } from "@app/db/schemas";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TRoleDALFactory } from "@app/services/role/role-dal";

import {
  getDefaultProjectMembershipRoleForUpdateProject,
  getDefaultProjectMembershipRoleSlug
} from "./project-role-fns";

const projectId = "project-1";
const customRole = { id: "4b7c2b1e-6a43-4c55-9a39-0d6f1f0d2a11", slug: "developer-readonly", projectId } as TRoles;

const roleDALWith = (roles: TRoles[]) =>
  ({
    find: vi.fn(async (filter: Partial<TRoles>) =>
      roles.filter((role) => Object.entries(filter).every(([key, value]) => role[key as keyof TRoles] === value))
    )
  }) as unknown as Pick<TRoleDALFactory, "find">;

const plan = (rbac: boolean) => ({ has: () => rbac });

describe("getDefaultProjectMembershipRoleForUpdateProject", () => {
  test("should store a built-in role by its slug", async () => {
    // Setup
    const roleDAL = roleDALWith([]);

    // Action
    const stored = await getDefaultProjectMembershipRoleForUpdateProject({
      membershipRoleSlug: "viewer",
      project: { id: projectId, type: ProjectType.SecretManager },
      roleDAL,
      plan: plan(false)
    });

    // Assert
    expect(stored).toBe("viewer");
  });

  test("should store a custom role by its id", async () => {
    // Setup
    const roleDAL = roleDALWith([customRole]);

    // Action
    const stored = await getDefaultProjectMembershipRoleForUpdateProject({
      membershipRoleSlug: "developer-readonly",
      project: { id: projectId, type: ProjectType.SecretManager },
      roleDAL,
      plan: plan(true)
    });

    // Assert
    expect(stored).toBe(customRole.id);
  });

  test("should refuse a custom role without the plan's RBAC", async () => {
    // Setup
    const roleDAL = roleDALWith([customRole]);

    // Action
    const result = getDefaultProjectMembershipRoleForUpdateProject({
      membershipRoleSlug: "developer-readonly",
      project: { id: projectId, type: ProjectType.SecretManager },
      roleDAL,
      plan: plan(false)
    });

    // Assert
    await expect(result).rejects.toThrow(BadRequestError);
    expect(roleDAL.find).not.toHaveBeenCalled();
  });

  test("should refuse a custom role from another project", async () => {
    // Action
    const result = getDefaultProjectMembershipRoleForUpdateProject({
      membershipRoleSlug: "developer-readonly",
      project: { id: "project-2", type: ProjectType.SecretManager },
      roleDAL: roleDALWith([customRole]),
      plan: plan(true)
    });

    // Assert
    await expect(result).rejects.toThrow(
      new NotFoundError({ message: "Project role with slug 'developer-readonly' not found" })
    );
  });

  test.each(["custom", "cryptographic-operator"])(
    "should refuse the reserved slug '%s', which a Secrets Management project doesn't list",
    async (slug) => {
      // Action
      const result = getDefaultProjectMembershipRoleForUpdateProject({
        membershipRoleSlug: slug,
        project: { id: projectId, type: ProjectType.SecretManager },
        roleDAL: roleDALWith([]),
        plan: plan(true)
      });

      // Assert
      await expect(result).rejects.toThrow(
        new BadRequestError({ message: `Role '${slug}' cannot be set as the project's default role.` })
      );
    }
  );
});

describe("getDefaultProjectMembershipRoleSlug", () => {
  test("should return a built-in default as it is stored", async () => {
    // Action
    const slug = await getDefaultProjectMembershipRoleSlug({
      project: { id: projectId, defaultMembershipRole: "member" },
      roleDAL: roleDALWith([])
    });

    // Assert
    expect(slug).toBe("member");
  });

  test("should return a custom default's current slug", async () => {
    // Action
    const slug = await getDefaultProjectMembershipRoleSlug({
      project: { id: projectId, defaultMembershipRole: customRole.id },
      roleDAL: roleDALWith([customRole])
    });

    // Assert
    expect(slug).toBe("developer-readonly");
  });

  test("should refuse with a readable error when the custom default no longer exists", async () => {
    // Action
    const result = getDefaultProjectMembershipRoleSlug({
      project: { id: projectId, defaultMembershipRole: customRole.id },
      roleDAL: roleDALWith([])
    });

    // Assert
    await expect(result).rejects.toThrow(NotFoundError);
  });
});
