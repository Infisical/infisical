import { AccessScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { membershipGroupServiceFactory } from "./membership-group-service";

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ isCloud: true }) };
});

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";

const arrange = ({ groupsInProject = 0, cap }: { groupsInProject?: number; cap?: number } = {}) => {
  const licenseService = new FakeLicenseService();
  if (cap !== undefined) licenseService.setPlan(ORG_ID, { platformGroupMembershipsPerProjectLimit: cap });
  const addMembers = vi.fn(async () => [{ toJSON: () => ({ id: "membership-1", roles: [] }) }]);
  const countProjectGroups = vi.fn(async () => groupsInProject);
  const service = membershipGroupServiceFactory({
    licenseService,
    projectMembershipService: {
      assertRolesAllowed: async () => undefined,
      authorizeAdd: async () => ({}),
      within: () => ({ addMembers })
    },
    membershipGroupDAL: {
      transaction: (work: (tx: unknown) => Promise<unknown>) => work({ executionPromise: Promise.resolve() }),
      countProjectGroups
    },
    usageMeteringService: { emit: () => undefined }
  } as unknown as Parameters<typeof membershipGroupServiceFactory>[0]);
  const add = () =>
    service.createMembership({
      actor: { org: { id: ORG_ID, rootOrgId: ORG_ID } } as unknown as TActorContext,
      scopeData: { scope: AccessScope.Project, orgId: ORG_ID, projectId: PROJECT_ID },
      data: { groupId: "group-1", roles: [{ role: "member", isTemporary: false }] }
    });
  return { add, addMembers, countProjectGroups };
};

describe("membershipGroupService.createMembership group cap", () => {
  test("should refuse adding a group past the project's cap", async () => {
    // Setup
    const { add, addMembers } = arrange({ groupsInProject: 2, cap: 2 });

    // Action
    const result = add();

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message:
        "This project already has the maximum of 2 groups. Remove groups that no longer need access before adding another.",
      details: { max: 2, used: 2 }
    });
    expect(addMembers).not.toHaveBeenCalled();
  });

  test("should allow adding a group up to the cap, counting the project's groups", async () => {
    // Setup
    const { add, addMembers, countProjectGroups } = arrange({ groupsInProject: 1, cap: 2 });

    // Action
    await add();

    // Assert
    expect(countProjectGroups).toHaveBeenCalledWith(PROJECT_ID, expect.anything());
    expect(addMembers).toHaveBeenCalledOnce();
  });

  test("should not count groups when the plan has no cap", async () => {
    // Setup
    const { add, addMembers, countProjectGroups } = arrange({ groupsInProject: 50 });

    // Action
    await add();

    // Assert
    expect(countProjectGroups).not.toHaveBeenCalled();
    expect(addMembers).toHaveBeenCalledOnce();
  });
});
