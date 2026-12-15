import { RuleViolationError } from "@app/domains/lib/errors";

import { ServerAdmins } from "./server-admins";

describe("ServerAdmins.assertCanDeleteUser", () => {
  test("should refuse deleting the only server admin", () => {
    // Setup
    const serverAdmins = ServerAdmins.of(["admin"]);

    // Action
    const action = () => serverAdmins.assertCanDeleteUser("admin");

    // Assert
    expect(action).toThrow(RuleViolationError);
    expect(action).toThrow(
      "Cannot delete the only server admin on this instance. Add another server admin to delete this user."
    );
  });

  test.each([
    ["another server admin is left", ["admin", "other"], "admin"],
    ["the user is not a server admin", ["admin"], "user"],
    ["the instance has no user server admin", [], "user"]
  ])("should allow the delete when %s", (_, adminIds, userId) => {
    // Action
    const action = () => ServerAdmins.of(adminIds).assertCanDeleteUser(userId);

    // Assert
    expect(action).not.toThrow();
  });
});

describe("ServerAdmins.assertCanDeleteUsers", () => {
  test.each([
    ["every server admin is deleted", ["admin", "other"], ["admin", "other", "user"]],
    ["the instance has no user server admin", [], ["user"]]
  ])("should refuse when %s", (_, adminIds, userIds) => {
    // Action
    const action = () => ServerAdmins.of(adminIds).assertCanDeleteUsers(userIds);

    // Assert
    expect(action).toThrow(
      "Instance must have at least one server admin. Add another server admin to delete these users."
    );
  });

  test("should allow the delete when a server admin is left", () => {
    // Action
    const action = () => ServerAdmins.of(["admin", "other"]).assertCanDeleteUsers(["admin", "user"]);

    // Assert
    expect(action).not.toThrow();
  });
});

describe("ServerAdmins.isOnly", () => {
  test("should be true only for the instance's single server admin", () => {
    // Setup
    const single = ServerAdmins.of(["admin"]);
    const several = ServerAdmins.of(["admin", "other"]);

    // Action
    const answers = [single.isOnly("admin"), single.isOnly("user"), several.isOnly("admin")];

    // Assert
    expect(answers).toEqual([true, false, false]);
  });
});
