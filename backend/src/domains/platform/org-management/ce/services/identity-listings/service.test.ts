import { describe, expect, test, vi } from "vitest";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { OrgIdentityListing } from "./listing";
import { IdentityListingService } from "./service";
import { SearchIdentitiesScope, TScopedIdentityRef } from "./types";

// Read(Identity) only for one identity: the org check passes, and the project's rule is conditional.
const CONDITIONAL_READ = [{ action: "read", subject: "identity", conditions: { identityId: { $eq: "visible-bot" } } }];

const rows: TScopedIdentityRef[] = [
  { id: "org-row", identityId: "org-bot", scope: SearchIdentitiesScope.OrganizationScope, projectId: null },
  { id: "kept", identityId: "visible-bot", scope: SearchIdentitiesScope.ProjectScope, projectId: "project-1" },
  { id: "hidden", identityId: "hidden-bot", scope: SearchIdentitiesScope.ProjectScope, projectId: "project-1" }
];

const scope = [SearchIdentitiesScope.OrganizationScope, SearchIdentitiesScope.ProjectScope];

const arrange = () => {
  const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: "org-1" }) });
  const permission = (forActor: Pick<TActorContext, "org">) =>
    ActorPermission.of({
      rules: CONDITIONAL_READ as never,
      usesNewPrivilegeSystem: forActor.org.shouldUseNewPrivilegeSystem
    });
  const listing = {
    listOrgIdentityMemberships: vi.fn<OrgIdentityListing["listOrgIdentityMemberships"]>(),
    countOrgIdentityMemberships: vi.fn<OrgIdentityListing["countOrgIdentityMemberships"]>(),
    searchOrgIdentityMemberships: vi.fn<OrgIdentityListing["searchOrgIdentityMemberships"]>(),
    searchScopedIdentityMemberships: vi
      .fn<OrgIdentityListing["searchScopedIdentityMemberships"]>()
      .mockResolvedValue({ docs: [], totalCount: 0 }),
    countScopedIdentityMemberships: vi.fn<OrgIdentityListing["countScopedIdentityMemberships"]>(),
    listIdentityProjectMemberships: vi.fn<OrgIdentityListing["listIdentityProjectMemberships"]>()
  };
  const service = new IdentityListingService({
    listing,
    identityService: { withLockedAuthMethods: async (docs) => docs.map((doc) => ({ ...doc })) as never },
    membershipService: {
      findEffectiveOrgMembership: vi.fn(),
      pageReachableProjects: vi.fn().mockResolvedValue({ projectIds: ["project-1"], totalCount: 1 })
    },
    orgPermissionService: { getOrgPermission: async ({ actor: forActor }) => permission(forActor) as never },
    folderGrantPermissions: {
      getProjectPermissionWithFolderGrants: async ({ actor: forActor }) => permission(forActor) as never
    },
    projectsService: { listOrgProjects: vi.fn() }
  });
  return { service, listing, actor };
};

describe("IdentityListingService.searchIdentities", () => {
  test("should have the listing drop project rows a conditional rule hides before it counts and pages", async () => {
    // Setup
    const { service, listing, actor } = arrange();

    // Action
    await service.searchIdentities({ actor, scope, limit: 10, offset: 0 });

    // Assert
    const [[input]] = listing.searchScopedIdentityMemberships.mock.calls;
    expect(input).toMatchObject({ accessibleProjectIds: ["project-1"], limit: 10, offset: 0 });
    expect(input.visible?.(rows).map((row) => row.id)).toEqual(["org-row", "kept"]);
  });
});

describe("IdentityListingService.countIdentities", () => {
  test("should count only the rows a conditional rule shows", async () => {
    // Setup
    const { service, listing, actor } = arrange();
    listing.countScopedIdentityMemberships.mockResolvedValue({ organization: 4, project: 1 });

    // Action
    const counts = await service.countIdentities({ actor, scope });

    // Assert
    const [[input]] = listing.countScopedIdentityMemberships.mock.calls;
    expect(input.visible?.(rows).map((row) => row.id)).toEqual(["org-row", "kept"]);
    expect(counts).toEqual({ organization: 4, project: 1 });
  });
});
