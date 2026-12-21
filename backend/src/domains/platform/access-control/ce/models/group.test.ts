import { randomUUID } from "node:crypto";

import { Group } from "./group";

describe("Group.create", () => {
  test("should keep the slug it is given", () => {
    // Action
    const group = Group.create({ orgId: randomUUID(), name: "Platform Team", slug: "platform" });

    // Assert
    expect(group.toJSON()).toMatchObject({ name: "Platform Team", slug: "platform" });
  });

  test("should derive a slug from the name, with a suffix, when none is given", () => {
    // Action
    const first = Group.create({ orgId: randomUUID(), name: "Platform Team" });
    const second = Group.create({ orgId: randomUUID(), name: "Platform Team" });

    // Assert
    expect(first.slug).toMatch(/^platform-team-[a-z0-9-]+$/);
    expect(first.slug).not.toBe(second.slug);
  });
});

describe("Group.isOwnedBy", () => {
  test("should be owned by the org that created it, not by an org it is linked into", () => {
    // Setup
    const orgId = randomUUID();
    const group = Group.create({ orgId, name: "Eng" });

    // Assert
    expect(group.isOwnedBy(orgId)).toBe(true);
    expect(group.isOwnedBy(randomUUID())).toBe(false);
  });
});

describe("Group.rename", () => {
  test("should change only what is given, and slugify a new slug", () => {
    // Setup
    const group = Group.create({ orgId: randomUUID(), name: "Eng", slug: "eng" });

    // Action
    group.rename({ name: "Engineering" });
    const afterName = group.toJSON();
    group.rename({ slug: "Core Engineering" });

    // Assert
    expect(afterName).toMatchObject({ name: "Engineering", slug: "eng" });
    expect(group.toJSON()).toMatchObject({ name: "Engineering", slug: "core-engineering" });
  });
});

describe("Group.refIn", () => {
  test("should name the group, its own org and the root it is locked under", () => {
    // Setup
    const orgId = randomUUID();
    const rootOrgId = randomUUID();
    const group = Group.create({ orgId, name: "Eng" });

    // Assert
    expect(group.refIn(rootOrgId)).toEqual({ id: group.id, orgId, rootOrgId });
  });
});
