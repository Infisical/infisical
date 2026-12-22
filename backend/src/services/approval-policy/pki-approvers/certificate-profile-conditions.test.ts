import { describe, expect, it, vi } from "vitest";

import {
  certificateProfileConditionsFactory,
  policyCoversProfile,
  updatePoliciesForRenamedProfile
} from "./certificate-profile-conditions";

const policy = (condition: { profileNames: string[]; profileIds?: string[]; unmatchedProfileNames?: string[] }) => ({
  conditions: { conditions: [condition] }
});

describe("policyCoversProfile", () => {
  const renamed = { profileId: "web-id", profileName: "web-prod" };
  const tookOldName = { profileId: "other-id", profileName: "web" };

  it.each([
    ["covers a renamed profile", { profileNames: ["web"], profileIds: ["web-id"] }, renamed, true],
    [
      "doesn't cover another profile with the old name",
      { profileNames: ["web"], profileIds: ["web-id"] },
      tookOldName,
      false
    ],
    ["covers by name a policy stored without IDs", { profileNames: ["web"] }, tookOldName, true],
    [
      "covers a profile that takes a name the migration couldn't match",
      { profileNames: ["web"], profileIds: [], unmatchedProfileNames: ["web"] },
      tookOldName,
      true
    ]
  ])("%s", (_label, condition, profile, expected) => {
    expect(policyCoversProfile(policy(condition), profile)).toBe(expected);
  });
});

describe("certificateProfileConditionsFactory.resolveConditions", () => {
  const resolve = (profileNames: string[][], scopeId: string | null = null) => {
    const certificateProfileDAL = { find: vi.fn().mockResolvedValue([{ id: "web-id", slug: "web" }]) };
    const pkiApplicationProfileDAL = { find: vi.fn().mockResolvedValue([]) };
    const result = certificateProfileConditionsFactory({
      certificateProfileDAL,
      pkiApplicationProfileDAL
    } as never).resolveConditions({
      projectId: "project",
      scopeId,
      conditions: profileNames.map((names) => ({ profileNames: names })),
      tx: "tx" as never
    });
    return { result, certificateProfileDAL };
  };

  it("stores the ID of each profile, read through the transaction that saves the policy", async () => {
    const { result, certificateProfileDAL } = resolve([["web"]]);
    expect(await result).toEqual([{ profileNames: ["web"], profileIds: ["web-id"] }]);
    expect(certificateProfileDAL.find).toHaveBeenCalledWith(expect.anything(), { tx: "tx" });
  });

  it.each([[[]], [[[]]], [[["web"], []]]])("refuses conditions that name no profile: %j", async (profileNames) => {
    await expect(resolve(profileNames as string[][]).result).rejects.toThrow(
      "Select at least one certificate profile. A policy without one never applies to any certificate."
    );
  });

  it("names every profile that doesn't exist, for a policy without an Application", async () => {
    await expect(resolve([["web", "wbe", "wen"]]).result).rejects.toThrow(
      "Certificate profiles 'wbe', 'wen' don't exist. Check the names, or remove them from the policy."
    );
  });

  it("refuses a profile that exists but isn't attached to the Application", async () => {
    await expect(resolve([["web"]], "app").result).rejects.toThrow(
      "Certificate profile 'web' isn't attached to this Application. Attach it to the Application first, or remove it from the policy."
    );
  });
});

describe("updatePoliciesForRenamedProfile", () => {
  const rename = async (conditions: unknown[], { attachedTo = ["app"] }: { attachedTo?: string[] } = {}) => {
    const approvalPolicyDAL = {
      findCertificatePoliciesForUpdate: vi
        .fn()
        .mockResolvedValue([{ id: "policy", scopeId: "app", conditions: { version: 1, conditions } }]),
      updateById: vi.fn<(id: string, doc: { conditions: { conditions: unknown[] } }) => void>()
    };
    const slugs: Record<string, string> = { "web-id": "web-prod", "api-id": "api" };
    const certificateProfileDAL = {
      find: vi.fn(({ $in: { id } }: { $in: { id: string[] } }) =>
        Promise.resolve(id.filter((entry) => slugs[entry]).map((entry) => ({ id: entry, slug: slugs[entry] })))
      )
    };
    await updatePoliciesForRenamedProfile(
      {
        approvalPolicyDAL,
        certificateProfileDAL,
        pkiApplicationProfileDAL: {
          find: vi.fn().mockResolvedValue(attachedTo.map((applicationId) => ({ applicationId })))
        }
      } as never,
      { projectId: "project", profileId: "web-id", previousName: "web" },
      "tx" as never
    );
    return approvalPolicyDAL.updateById.mock.calls[0]?.[1].conditions.conditions;
  };

  it("stores the ID in the condition that covered the profile by name, and leaves the others matching as they did", async () => {
    expect(
      await rename([{ profileNames: ["web", "later"] }, { profileNames: ["old-api"], profileIds: ["api-id"] }])
    ).toEqual([
      { profileNames: ["web-prod", "later"], profileIds: ["web-id"], unmatchedProfileNames: ["later"] },
      { profileNames: ["api"], profileIds: ["api-id"] }
    ]);
  });

  it("keeps waiting for the name when the renamed profile isn't attached to the policy's Application", async () => {
    expect(
      await rename([{ profileNames: ["web"], profileIds: [], unmatchedProfileNames: ["web"] }], {
        attachedTo: ["other"]
      })
    ).toEqual([{ profileNames: ["web-prod", "web"], profileIds: ["web-id"], unmatchedProfileNames: ["web"] }]);
  });

  it("drops a condition whose profiles were all deleted", async () => {
    expect(
      await rename([
        { profileNames: ["web"], profileIds: ["web-id"] },
        { profileNames: ["gone"], profileIds: ["gone-id"] }
      ])
    ).toEqual([{ profileNames: ["web-prod"], profileIds: ["web-id"], unmatchedProfileNames: [] }]);
  });

  it("doesn't write a policy that doesn't cover the profile", async () => {
    expect(await rename([{ profileNames: ["web"], profileIds: ["api-id"] }])).toBeUndefined();
  });
});
