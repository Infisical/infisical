import { ScimRequestError } from "@app/lib/errors";

import { applyScimPatch, buildScimUser, isScimActive } from "./scim-fns";

const scimErrorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof ScimRequestError) return err;
    throw err;
  }
  throw new Error("expected a ScimRequestError");
};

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

  test("applies a valid operation", () => {
    const patched = applyScimPatch(user(), [{ op: "replace", path: "active", value: false }]);
    expect(patched.active).toBe(false);
  });

  test("answers 400 with the library's scimType for a malformed path", () => {
    const err = scimErrorOf(() => applyScimPatch(user(), [{ op: "replace", path: "name[", value: "x" }]));
    expect(err.status).toBe(400);
    expect(err.scimType).toBe("invalidSyntax");
  });
});

describe("isScimActive", () => {
  test.each([
    [true, true],
    [false, false],
    ["True", true],
    ["False", false],
    ["false", false]
  ])("reads %s as %s", (value, expected) => {
    expect(isScimActive(value)).toBe(expected);
  });
});
