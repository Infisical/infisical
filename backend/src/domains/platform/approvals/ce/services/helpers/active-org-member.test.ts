import { describe, expect, it } from "vitest";

import { isActiveOrgMember, TActiveOrgMemberDeps } from "./active-org-member";

const depsWith = ({ subOrgActive, rootActive }: { subOrgActive: boolean; rootActive: boolean | null }) =>
  ({
    membershipService: {
      findEffectiveOrgMembership: async ({ orgId }: { orgId: string }) => {
        if (orgId === "sub-org") return { isActive: subOrgActive };
        return rootActive === null ? null : { isActive: rootActive };
      }
    },
    organizationsService: {
      findRootOrgId: async (orgId: string) => (orgId === "sub-org" ? "root-org" : orgId)
    }
  }) as unknown as TActiveOrgMemberDeps;

describe("isActiveOrgMember", () => {
  it("should accept an active member of a sub-org whose root membership is active", async () => {
    // Action
    const isActive = await isActiveOrgMember(depsWith({ subOrgActive: true, rootActive: true }), "user-1", "sub-org");

    // Assert
    expect(isActive).toBe(true);
  });

  it.each([
    ["a deactivated root membership", { subOrgActive: true, rootActive: false }],
    ["no root membership", { subOrgActive: true, rootActive: null }],
    ["a deactivated sub-org membership", { subOrgActive: false, rootActive: true }]
  ])("should refuse a sub-org member with %s", async (_, memberships) => {
    // Action
    const isActive = await isActiveOrgMember(depsWith(memberships), "user-1", "sub-org");

    // Assert
    expect(isActive).toBe(false);
  });
});
