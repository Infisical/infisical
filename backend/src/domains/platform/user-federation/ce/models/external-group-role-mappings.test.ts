import { OrgMembershipRole } from "@app/db/schemas";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { ExternalGroupRoleMappings } from "./external-group-role-mappings";

const mappings = (...entries: [string, string, string | null][]) =>
  ExternalGroupRoleMappings.create({
    orgId: "org-1",
    mappings: entries.map(([groupName, role, roleId]) => ({ groupName, role, roleId }))
  });

describe("ExternalGroupRoleMappings", () => {
  test("should refuse a group mapped twice", () => {
    // Action
    const create = () =>
      mappings(["engineering", OrgMembershipRole.Member, null], ["engineering", OrgMembershipRole.Admin, null]);

    // Assert
    expect(create).toThrow(RuleViolationError);
    expect(create).toThrow(
      "Group 'engineering' is mapped more than once. Map each group to a single organization role."
    );
  });

  test("should give a mapped group's role and nothing for an unmapped one", () => {
    // Setup
    const current = mappings(["engineering", OrgMembershipRole.Custom, "role-1"]);

    // Action
    const mapped = current.roleFor("engineering");
    const unmapped = current.roleFor("sales");

    // Assert
    expect(mapped).toEqual({ groupName: "engineering", role: OrgMembershipRole.Custom, roleId: "role-1" });
    expect(unmapped).toBeNull();
  });

  test("should accept the set the caller read in any order, and refuse one changed since", () => {
    // Setup
    const current = mappings(["a", OrgMembershipRole.Member, null], ["b", OrgMembershipRole.Admin, null]);

    // Action
    const unchanged = () =>
      current.assertUnchangedSince([
        { groupName: "b", role: OrgMembershipRole.Admin, roleId: null },
        { groupName: "a", role: OrgMembershipRole.Member, roleId: null }
      ]);
    const changed = () =>
      current.assertUnchangedSince([{ groupName: "a", role: OrgMembershipRole.Member, roleId: null }]);

    // Assert
    expect(unchanged).not.toThrow();
    expect(changed).toThrow(StateConflictError);
    expect(changed).toThrow("were changed by another user while you were saving");
  });

  test("should list what a replacement grants and what it takes away, not counting No Access", () => {
    // Setup
    const current = mappings(
      ["kept", OrgMembershipRole.Member, null],
      ["changed", OrgMembershipRole.Member, null],
      ["dropped", OrgMembershipRole.Admin, null],
      ["blocked", OrgMembershipRole.NoAccess, null],
      ["custom", OrgMembershipRole.Custom, "role-1"]
    );
    const next = mappings(
      ["kept", OrgMembershipRole.Member, null],
      ["changed", OrgMembershipRole.Admin, null],
      ["added", OrgMembershipRole.Member, null],
      ["custom", OrgMembershipRole.Custom, "role-2"]
    );

    // Action
    const { granted, replaced } = current.changesTo(next);

    // Assert
    expect(granted.map(({ groupName }) => groupName).sort()).toEqual(["added", "changed", "custom"]);
    expect(replaced.map(({ groupName }) => groupName).sort()).toEqual(["changed", "custom", "dropped"]);
  });
});
