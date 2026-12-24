import { deleteOrgMembershipsFn } from "./org-fns";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const arrange = (removedUserIds: string[]) => {
  const steps: string[] = [];
  const tx = { executionPromise: Promise.resolve() };
  const unlinkFromOrg = vi.fn(async () => {
    steps.push("unlink");
  });
  const revokeActorsInOrgs = vi.fn(async () => {
    steps.push("revoke");
    return { revoked: [], sendPamCancellations: () => steps.push("pam") };
  });
  const remove = () =>
    deleteOrgMembershipsFn({
      orgMembershipIds: ["membership-1"],
      orgId: "root",
      orgDAL: {
        find: async () => [{ id: "sub" }],
        transaction: async (cb: (trx: unknown) => Promise<unknown>) => {
          const result = await cb(tx);
          steps.push("commit");
          return result;
        }
      },
      orgUserMembershipService: {
        within: () => ({ removeUsers: async () => ({ removed: [{ id: "membership-1" }], userIds: removedUserIds }) })
      },
      federatedAccountService: { within: () => ({ unlinkFromOrg }) },
      projectAccessRevokeService: { revokeActorsInOrgs },
      usageMeteringService: {
        syncSeats: async () => {
          steps.push("seats");
        }
      },
      auditLogService: { createAuditLog: vi.fn() }
    } as never);
  return { remove, steps, tx, unlinkFromOrg, revokeActorsInOrgs };
};

describe("deleteOrgMembershipsFn", () => {
  test("should unlink the removed users' aliases and revoke their access before the commit", async () => {
    const { remove, steps, tx, unlinkFromOrg, revokeActorsInOrgs } = arrange(["user-1"]);

    const removed = await remove();

    expect(removed).toEqual([{ id: "membership-1" }]);
    expect(steps).toEqual(["unlink", "revoke", "commit", "seats", "pam"]);
    expect(unlinkFromOrg).toHaveBeenCalledWith({ userIds: ["user-1"], orgId: "root" });
    expect(revokeActorsInOrgs).toHaveBeenCalledWith({ orgIds: ["root", "sub"], userIds: ["user-1"] }, tx);
  });

  test("should touch no alias or access when no user was removed", async () => {
    const { remove, unlinkFromOrg, revokeActorsInOrgs } = arrange([]);

    await remove();

    expect(unlinkFromOrg).not.toHaveBeenCalled();
    expect(revokeActorsInOrgs).not.toHaveBeenCalled();
  });
});
