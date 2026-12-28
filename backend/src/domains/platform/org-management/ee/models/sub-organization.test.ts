import { RuleViolationError } from "@app/domains/lib/errors";

import { SubOrganization } from "./sub-organization";

const parent = { id: "parent-org", rootOrgId: "root-org" };

describe("SubOrganization.create", () => {
  test("should make the slug from the name unless one is given, under its parent and root", () => {
    // Action
    const fromName = SubOrganization.create({ name: "Platform Team", parent }).toJSON();
    const given = SubOrganization.create({ name: "Platform Team", slug: "plat", parent }).toJSON();

    // Assert
    expect(fromName).toMatchObject({ slug: "platform-team", parentOrgId: "parent-org", rootOrgId: "root-org" });
    expect(given.slug).toBe("plat");
    expect(given.id).not.toBe(fromName.id);
  });
});

describe("SubOrganization.rename", () => {
  const existing = () => SubOrganization.create({ name: "Team", parent });

  test("should change the slug with the name when only a name is given", () => {
    // Setup
    const subOrg = existing();

    // Action
    const changes = subOrg.rename({ name: "New Name" });

    // Assert
    expect(changes).toEqual({ name: "New Name", slug: "new-name" });
    expect(subOrg.toJSON()).toMatchObject({ name: "New Name", slug: "new-name" });
  });

  test("should change each on its own when both are given, and only the slug when it comes alone", () => {
    // Action
    const both = existing().rename({ name: "New Name", slug: "kept" });
    const slugOnly = existing().rename({ slug: "other" });

    // Assert
    expect(both).toEqual({ name: "New Name", slug: "kept" });
    expect(slugOnly).toEqual({ slug: "other" });
  });

  test("should change nothing when nothing is asked", () => {
    // Setup
    const subOrg = existing();

    // Action
    const changes = subOrg.rename({});

    // Assert
    expect(changes).toEqual({});
    expect(subOrg.toJSON()).toMatchObject({ name: "Team", slug: "team" });
  });
});

describe("SubOrganization.assertSlugFree", () => {
  test("should refuse a slug another sub-org of the parent holds, and accept its own or a free one", () => {
    // Setup
    const subOrg = SubOrganization.create({ name: "Team", parent });
    const other = SubOrganization.create({ name: "Team", parent });

    // Action / Assert
    expect(() => subOrg.assertSlugFree(other)).toThrow(
      new RuleViolationError({ message: 'Sub-organization with slug "team" already exists' })
    );
    expect(() => subOrg.assertSlugFree(SubOrganization.restore(subOrg.toJSON()))).not.toThrow();
    expect(() => subOrg.assertSlugFree(null)).not.toThrow();
  });
});
