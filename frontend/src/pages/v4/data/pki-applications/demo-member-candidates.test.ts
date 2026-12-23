// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  seedAccessState,
  seedStressedAccessState,
  seedSubOrgAccessState
} from "../access/fixtures";
import { pkiApplicationsDemo } from "./demo";
import { DEMO_PROJECT_ID } from "./demo-store";

describe("Certificate Manager demo identity candidates", () => {
  const offered = pkiApplicationsDemo.useMemberCandidates(DEMO_PROJECT_ID, true).identities.data;

  it("offers at least one identity", () => {
    expect(offered?.length).toBeGreaterThan(0);
  });

  it("offers only identities the Access demo lists in the Certificate Manager project", () => {
    const state = seedAccessState();
    const projectIdentityIds = state.projectMemberships.flatMap((membership) =>
      membership.kind === "identity" && membership.projectId === DEMO_PROJECT_ID
        ? [membership.identityId]
        : []
    );
    const orgIdentityIds = state.identityOrgMemberships.map(({ identityId }) => identityId);

    offered?.forEach(({ value }) => {
      expect(projectIdentityIds).toContain(value);
      expect(orgIdentityIds).toContain(value);
    });
  });
});

describe.each([
  ["default", seedAccessState],
  ["sub-org", seedSubOrgAccessState],
  ["stressed", seedStressedAccessState]
])("%s Access demo", (_, seed) => {
  it("gives every identity its own org membership id", () => {
    const ids = seed().identityOrgMemberships.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
