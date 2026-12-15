import { RuleViolationError } from "@app/domains/lib/errors";

import { isScimRefusal } from "./scim-errors";
import {
  applyScimPatch,
  assertParsableScimFilter,
  buildScimGroup,
  buildScimUser,
  parseScimGroupFilter
} from "./scim-resources";

const refusalOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof RuleViolationError && isScimRefusal(err)) return err;
    throw err;
  }
  throw new Error("expected a SCIM refusal");
};

describe("parseScimGroupFilter", () => {
  test("should keep a display name containing the operator text intact", () => {
    expect(parseScimGroupFilter('displayName eq "Requests"')).toEqual({ name: "Requests" });
    expect(parseScimGroupFilter('displayName eq "equity eq team"')).toEqual({ name: "equity eq team" });
  });

  test("should treat the attribute name case-insensitively", () => {
    expect(parseScimGroupFilter('DisplayName eq "Eng"')).toEqual({ name: "Eng" });
  });

  test("should look up by id, and match nothing for an id that is not a UUID", () => {
    const id = "2b9f6c1e-1f0a-4d6e-9a43-6a3e6f1c2d7b";
    expect(parseScimGroupFilter(`id eq "${id}"`)).toEqual({ id });
    expect(parseScimGroupFilter('id eq "not-a-uuid"')).toBeNull();
  });

  test("should return no constraint without a filter", () => {
    expect(parseScimGroupFilter(undefined)).toEqual({});
  });

  test.each(["displayName eq", 'displayName sw "Eng"', 'externalId eq "x"', 'displayName eq "a" or id eq "b"'])(
    "should refuse %s as invalidFilter",
    (filter) => {
      const err = refusalOf(() => parseScimGroupFilter(filter));
      expect(err.details.scimType).toBe("invalidFilter");
    }
  );
});

describe("assertParsableScimFilter", () => {
  test("should accept a valid filter and refuse one that does not parse", () => {
    expect(() => assertParsableScimFilter('userName eq "a@b.test" and active eq true')).not.toThrow();
    const err = refusalOf(() => assertParsableScimFilter("userName eq"));
    expect(err.message).toBe("The filter 'userName eq' could not be parsed.");
    expect(err.details.scimType).toBe("invalidFilter");
  });
});

describe("applyScimPatch", () => {
  const user = () =>
    buildScimUser({
      orgMembershipId: "m-1",
      username: "a@b.test",
      email: "a@b.test",
      firstName: "Ada",
      lastName: "L",
      active: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });

  test("should apply a valid operation", () => {
    const patched = applyScimPatch(user(), [{ op: "replace", path: "active", value: false }]);
    expect(patched.active).toBe(false);
  });

  test("should refuse a malformed path with the library's scimType", () => {
    const err = refusalOf(() => applyScimPatch(user(), [{ op: "replace", path: "name[", value: "x" }]));
    expect(err.details.scimType).toBe("invalidSyntax");
  });

  test("should add and remove group members by value", () => {
    const group = buildScimGroup({
      groupId: "g-1",
      name: "Eng",
      members: [{ value: "m-1" }, { value: "m-2" }],
      createdAt: new Date(),
      updatedAt: new Date()
    });

    const patched = applyScimPatch(group, [
      { op: "add", path: "members", value: [{ value: "m-3" }] },
      { op: "remove", path: 'members[value eq "m-1"]' }
    ]);

    expect(patched.members.map((member) => member.value)).toEqual(["m-2", "m-3"]);
  });
});

describe("buildScimUser", () => {
  test("should show an empty name part as an empty string and leave out a missing email", () => {
    const user = buildScimUser({
      orgMembershipId: "m-1",
      username: "ada",
      email: null,
      firstName: null,
      lastName: "L",
      active: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });

    expect(user).toMatchObject({ displayName: "null L", name: { givenName: "", familyName: "L" }, emails: [] });
  });
});
