import { OrgMembershipRole, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { Role } from "../models/role";
import { accessControlServices } from "../testing/access-control-services";
import { RoleStore } from "./role-store";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

describe("RoleStore on Postgres", () => {
  const h = setupIntegration();

  const store = () => new RoleStore(poolStoreConnection(h.db, () => h.db));

  test("should store the rules packed as JSON that grants resolve and the API unpacks", async () => {
    // Setup
    const org = await h.factories.organization();
    const role = Role.create({ owner: { orgId: org.id }, name: "Biller", slug: "biller", rules: readSecrets });

    // Action
    const stored = await store().insert(role);

    // Assert
    expect(stored.unpackedRules()).toEqual([expect.objectContaining(readSecrets[0])]);
    const [row] = await h.db(TableName.Role).where({ id: role.id });
    expect(Array.isArray(row.permissions)).toBe(true);
    const { roleService } = accessControlServices(h.db);
    const [resolved] = await roleService.resolveRoles({
      owner: { orgId: org.id },
      slugs: ["biller"],
      builtInSlugs: [OrgMembershipRole.Admin]
    });
    expect(resolved.grant.isCustom()).toBe(true);
  });

  test("should list the custom roles of the given projects only, in one read", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project: first } = await h.factories.project({ orgId: org.id });
    const { project: second } = await h.factories.project({ orgId: org.id });
    const { project: other } = await h.factories.project({ orgId: org.id });
    await store().insert(Role.create({ owner: { projectId: first.id }, name: "B", slug: "b-role", rules: [] }));
    await store().insert(Role.create({ owner: { projectId: second.id }, name: "A", slug: "a-role", rules: [] }));
    await store().insert(Role.create({ owner: { projectId: other.id }, name: "C", slug: "c-role", rules: [] }));

    // Action
    const roles = await store().listByProjects([first.id, second.id]);

    // Assert
    expect(roles.map((role) => role.slug)).toEqual(["a-role", "b-role"]);
    expect(await store().listByProjects([])).toEqual([]);
  });

  test("should refuse a second role taking the slug in the same org, through the unique index", async () => {
    // Setup
    const org = await h.factories.organization();
    await store().insert(Role.create({ owner: { orgId: org.id }, name: "A", slug: "dup", rules: [] }));

    // Action
    const result = store().insert(Role.create({ owner: { orgId: org.id }, name: "B", slug: "dup", rules: [] }));

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Role with dup already exists" }));
  });

  test("should save changes and refuse deleting a role an assignment still references", async () => {
    // Setup
    const { org, adminOrgMembership } = await h.newTenant();
    const role = await store().insert(Role.create({ owner: { orgId: org.id }, name: "A", slug: "used", rules: [] }));
    await h
      .db(TableName.MembershipRole)
      .insert({ membershipId: adminOrgMembership.id, role: "custom", customRoleId: role.id });
    role.change({ name: "Renamed", rules: readSecrets });

    // Action
    const saved = await store().save(role);
    const refused = await store()
      .delete(saved)
      .catch((error: unknown) => error);

    // Assert
    expect(saved.name).toBe("Renamed");
    expect(refused).toBeInstanceOf(RuleViolationError);
    expect(await store().countAssignments(role.id)).toBe(1);
    expect(await store().findById({ orgId: org.id }, role.id)).not.toBeNull();
  });

  test("should find a project's role by id alone and never an org's", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id });
    const projectRole = await store().insert(
      Role.create({ owner: { projectId: project.id }, name: "Reader", slug: "reader", rules: readSecrets })
    );
    const orgRole = await store().insert(
      Role.create({ owner: { orgId: org.id }, name: "Biller", slug: "biller", rules: [] })
    );

    // Action
    const found = await store().findProjectRole(projectRole.id);
    const notProjectRole = await store().findProjectRole(orgRole.id);

    // Assert
    expect(found?.projectId).toBe(project.id);
    expect(notProjectRole).toBeNull();
  });

  test("should count the org roles of a root org's tree and the roles of one project", async () => {
    // Setup
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const otherRoot = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: root.id });
    const { project: otherProject } = await h.factories.project({ orgId: root.id });
    const insert = (owner: { orgId: string } | { projectId: string }, slug: string) =>
      store().insert(Role.create({ owner, name: slug, slug, rules: [] }));
    await insert({ orgId: root.id }, "root-role");
    await insert({ orgId: subOrg.id }, "sub-role");
    await insert({ orgId: otherRoot.id }, "other-role");
    await insert({ projectId: project.id }, "project-role");
    await insert({ projectId: otherProject.id }, "other-project-role");

    // Action
    const inTree = await store().countOrgRolesInOrgTree(root.id);
    const inProject = await store().countProjectRoles(project.id);

    // Assert
    expect(inTree).toBe(2);
    expect(inProject).toBe(1);
  });
});
