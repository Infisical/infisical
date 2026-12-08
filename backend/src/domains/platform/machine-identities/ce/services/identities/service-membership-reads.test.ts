import { describe, expect, test, vi } from "vitest";

import { AccessScope } from "@app/db/schemas";

import { buildIdentityServices, ORG_ID } from "../../testing/identity-services-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const scope = { scope: AccessScope.Organization as const, orgId: ORG_ID };

describe("IdentityService.pageIdentityMemberships", () => {
  test("should filter by name containing and by any of the roles", async () => {
    // Setup
    const { identityService, membershipListing } = buildIdentityServices();

    // Action
    await identityService.pageIdentityMemberships({ scope, limit: 20, offset: 40, name: "ci", roles: ["admin"] });

    // Assert
    expect(membershipListing.pageIdentityMemberships).toHaveBeenCalledWith({
      scope,
      limit: 20,
      offset: 40,
      searchFilter: { name: { $contains: "ci" }, role: { $in: ["admin"] } }
    });
  });

  test("should apply neither filter for an empty name and no roles", async () => {
    // Setup
    const { identityService, membershipListing } = buildIdentityServices();

    // Action
    await identityService.pageIdentityMemberships({ scope, name: "", roles: [] });

    // Assert
    expect(membershipListing.pageIdentityMemberships).toHaveBeenCalledWith({
      scope,
      limit: undefined,
      offset: undefined,
      searchFilter: { name: undefined, role: undefined }
    });
  });
});
