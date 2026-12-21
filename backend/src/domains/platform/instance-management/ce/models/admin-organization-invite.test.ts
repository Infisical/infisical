import { RuleViolationError } from "@app/domains/lib/errors";

import { AdminOrganizationInvite } from "./admin-organization-invite";

describe("AdminOrganizationInvite.create", () => {
  test("should invite each address once, however it was typed", () => {
    // Action
    const invite = AdminOrganizationInvite.create([" Ada@Example.com", "ada@example.com", "grace@example.com"]);

    // Assert
    expect(invite.emails).toEqual(["ada@example.com", "grace@example.com"]);
  });

  test("should refuse a disposable address", () => {
    // Action
    const create = () => AdminOrganizationInvite.create(["ada@mailinator.com"]);

    // Assert
    expect(create).toThrow(
      new RuleViolationError({ name: "InviteUser", message: "Disposable emails are not allowed" })
    );
  });

  test("should name every malformed address", () => {
    // Action
    const create = () => AdminOrganizationInvite.create(["ada@example.com", "not-an-email", "also bad@"]);

    // Assert
    expect(create).toThrow(/^Invalid email formats: .*not-an-email.*also bad@/);
  });
});
