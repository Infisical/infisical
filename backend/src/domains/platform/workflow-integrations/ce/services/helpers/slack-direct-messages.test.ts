import { describe, expect, test } from "vitest";

import { isReturnPathInOrg } from "./slack-direct-messages";

describe("isReturnPathInOrg", () => {
  test.each([
    ["/organizations/org-1/pam/accounts?tab=approvals", true],
    ["/organizations/org-2/pam/accounts", false],
    ["/organizations/org-1", false],
    ["https://evil.example.com/organizations/org-1/", false],
    ["//evil.example.com/organizations/org-1/", false],
    [undefined, false]
  ])("should read %s as %s", (returnTo, expected) => {
    // Action
    const result = isReturnPathInOrg("org-1", returnTo);

    // Assert
    expect(result).toBe(expected);
  });
});
