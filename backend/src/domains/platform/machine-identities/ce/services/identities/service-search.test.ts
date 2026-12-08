import { describe, expect, test, vi } from "vitest";

import { buildActor, buildIdentityServices } from "../../testing/identity-services-fixture";
import { SearchIdentitiesScope, TScopedIdentityRef } from "../dependencies";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// Read(Identity) only for one identity: the org check passes, and the project's rule is conditional.
const CONDITIONAL_READ = [{ action: "read", subject: "identity", conditions: { identityId: { $eq: "visible-bot" } } }];

const rows: TScopedIdentityRef[] = [
  { id: "org-row", identityId: "org-bot", scope: SearchIdentitiesScope.OrganizationScope, projectId: null },
  { id: "kept", identityId: "visible-bot", scope: SearchIdentitiesScope.ProjectScope, projectId: "project-1" },
  { id: "hidden", identityId: "hidden-bot", scope: SearchIdentitiesScope.ProjectScope, projectId: "project-1" }
];

const scope = [SearchIdentitiesScope.OrganizationScope, SearchIdentitiesScope.ProjectScope];

const arrange = () => {
  const services = buildIdentityServices({ actorRules: CONDITIONAL_READ as never });
  vi.spyOn(services.membershipService, "pageReachableProjects").mockResolvedValue({
    projectIds: ["project-1"],
    totalCount: 1
  });
  return services;
};

describe("IdentityService.searchIdentities", () => {
  test("should have the listing drop project rows a conditional rule hides before it counts and pages", async () => {
    // Setup
    const { identityService, membershipListing } = arrange();

    // Action
    await identityService.searchIdentities({ actor: buildActor(), scope, limit: 10, offset: 0 });

    // Assert
    const [[input]] = membershipListing.searchScopedIdentityMemberships.mock.calls;
    expect(input).toMatchObject({ accessibleProjectIds: ["project-1"], limit: 10, offset: 0 });
    expect(input.visible?.(rows).map((row) => row.id)).toEqual(["org-row", "kept"]);
  });
});

describe("IdentityService.countIdentities", () => {
  test("should count only the rows a conditional rule shows", async () => {
    // Setup
    const { identityService, membershipListing } = arrange();
    membershipListing.countScopedIdentityMemberships.mockResolvedValue({ organization: 4, project: 1 });

    // Action
    const counts = await identityService.countIdentities({ actor: buildActor(), scope });

    // Assert
    const [[input]] = membershipListing.countScopedIdentityMemberships.mock.calls;
    expect(input.visible?.(rows).map((row) => row.id)).toEqual(["org-row", "kept"]);
    expect(counts).toEqual({ organization: 4, project: 1 });
  });
});
