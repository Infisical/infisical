import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { OrderByDirection } from "@app/lib/types";

import { compileMembershipSearch, pageOf, passingRoles, roleSortKey, sortByKey } from "./membership-search";

const builtIn = (role: string) => ({ role, customRoleSlug: null, customRoleName: null });
const custom = (slug: string, name: string) => ({ role: "custom", customRoleSlug: slug, customRoleName: name });
const ALL_COLUMNS = ["customRoleName", "customRoleSlug", "role"] as const;

describe("compileMembershipSearch and passingRoles", () => {
  test("should pass a membership when any one role row meets every term", () => {
    // Setup
    const search = compileMembershipSearch(
      { role: { $neq: "admin" }, $or: [{ role: "viewer" }, { name: { $contains: "zeta" } }] } as never,
      [...ALL_COLUMNS]
    );

    // Action and Assert
    expect(passingRoles(search, "alpha", [builtIn("admin"), builtIn("viewer")])).toEqual([builtIn("viewer")]);
    expect(passingRoles(search, "Zeta-1", [builtIn("admin"), builtIn("member")])).toEqual([builtIn("member")]);
    expect(passingRoles(search, "alpha", [builtIn("admin"), builtIn("member")])).toBeNull();
  });

  test("should match a $neq on a built-in role through its role column, never its null slug", () => {
    // Setup
    const search = compileMembershipSearch({ role: { $neq: "member" } }, ["customRoleSlug", "role"]);

    // Action and Assert
    expect(passingRoles(search, "bot", [builtIn("member")])).toBeNull();
    expect(passingRoles(search, "bot", [custom("deployer", "Deployer")])).toEqual([custom("deployer", "Deployer")]);
  });

  test("should match a role by its name only where the name column is searched", () => {
    // Setup
    const withName = compileMembershipSearch({ role: { $contains: "release" } as never }, [...ALL_COLUMNS]);
    const withoutName = compileMembershipSearch({ role: { $contains: "release" } as never }, [
      "customRoleSlug",
      "role"
    ]);
    const roles = [custom("deployer", "Release Manager")];

    // Action and Assert
    expect(passingRoles(withName, "bot", roles)).toEqual(roles);
    expect(passingRoles(withoutName, "bot", roles)).toBeNull();
  });

  test("should keep every role row for a search with no role terms, and skip $or branches without terms", () => {
    // Setup
    const search = compileMembershipSearch({ $or: [{}, { name: { $contains: "gamma" } }] } as never, [...ALL_COLUMNS]);
    const roles = [builtIn("admin"), builtIn("viewer")];

    // Action and Assert
    expect(search.referencesRole).toBe(false);
    expect(passingRoles(search, "gamma-1", roles)).toEqual(roles);
    expect(passingRoles(search, "alpha", roles)).toBeNull();
    expect(passingRoles(compileMembershipSearch(undefined, [...ALL_COLUMNS]), "any", [])).toEqual([]);
  });

  test("should expose a top-level role term for Access Control to filter by", () => {
    // Action
    const search = compileMembershipSearch({ role: "admin", $or: [{ name: "x" }] } as never, [...ALL_COLUMNS]);

    // Assert
    expect(search.referencesRole).toBe(true);
    expect(search.requiredRole).toBe("admin");
  });

  test("should refuse an attribute it can't search", () => {
    // Action and Assert
    expect(() => compileMembershipSearch({ slug: "x" } as never, [...ALL_COLUMNS])).toThrow(RuleViolationError);
    expect(() => compileMembershipSearch({ $or: [{ slug: "x" }] } as never, [...ALL_COLUMNS])).toThrow(
      RuleViolationError
    );
  });
});

describe("roleSortKey", () => {
  test("should take the lowest of each role row's slug or built-in name", () => {
    // Action and Assert
    expect(roleSortKey([builtIn("viewer"), custom("auditor", "Z"), builtIn("member")])).toBe("auditor");
    expect(roleSortKey([])).toBeNull();
  });
});

describe("sortByKey and pageOf", () => {
  const row = (id: string, key: string | number | null) => ({ id, key });

  test("should order by code point, nulls last in either direction, ties by id", () => {
    // Setup
    const rows = [row("3", "b"), row("1", null), row("4", "B"), row("2", "b"), row("5", "_a"), row("6", "-a")];

    // Action
    const ascending = sortByKey(rows, (r) => r.key).map((r) => r.id);
    const descending = sortByKey(rows, (r) => r.key, OrderByDirection.DESC).map((r) => r.id);

    // Assert
    expect(ascending).toEqual(["6", "4", "5", "2", "3", "1"]);
    expect(descending).toEqual(["2", "3", "5", "4", "6", "1"]);
  });

  test("should page with offset alone, limit alone, or both", () => {
    // Setup
    const rows = [1, 2, 3, 4, 5];

    // Action and Assert
    expect(pageOf(rows, {})).toEqual(rows);
    expect(pageOf(rows, { offset: 3 })).toEqual([4, 5]);
    expect(pageOf(rows, { limit: 2 })).toEqual([1, 2]);
    expect(pageOf(rows, { limit: 2, offset: 4 })).toEqual([5]);
  });
});
