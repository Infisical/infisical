import { orgDeletionServiceFactory } from "./org-deletion-service";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
// Shaped like a Knex transaction, so it can be sealed for the domain.
const TX = { isTx: true, executionPromise: Promise.resolve() };

const build = (projects: { id: string; version: number }[] = []) => {
  const calls: string[] = [];
  const deleted = { id: ORG_ID, rootOrgId: null };
  const orgDAL = {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push("tx");
      return fn(TX);
    })
  };
  const deleteOrganization = vi.fn(async () => {
    calls.push("delete");
    return deleted;
  });
  const organizationsService = { within: vi.fn(() => ({ deleteOrganization })) };
  const honeyTokenCleanupService = {
    revokeOrgHoneyTokens: vi.fn(async () => {
      calls.push("honey-tokens");
    })
  };
  const folderDAL = { findByProjectId: vi.fn(async (projectId: string) => [{ id: `folder-${projectId}` }]) };
  const secretDAL = { find: vi.fn(async () => [{ id: "legacy-secret", secretReminderRepeatDays: 7 }]) };
  const reminderService = { deleteReminderBySecretId: vi.fn(async () => {}) };
  const service = orgDeletionServiceFactory({
    orgDAL,
    organizationsService,
    projectDAL: { find: vi.fn(async () => projects) },
    secretDAL,
    folderDAL,
    reminderService,
    honeyTokenCleanupService
  } as unknown as Parameters<typeof orgDeletionServiceFactory>[0]);
  return { service, organizationsService, deleteOrganization, deleted, calls, folderDAL, reminderService };
};

describe("orgDeletionServiceFactory", () => {
  test("should clean up outside the transaction, then have Organizations delete the org in it", async () => {
    // Setup
    const { service, organizationsService, deleteOrganization, deleted, calls } = build();

    // Action
    const org = await service.deleteOrganization(ORG_ID);

    // Assert
    expect(org).toBe(deleted);
    expect(calls).toEqual(["honey-tokens", "tx", "delete"]);
    expect(organizationsService.within).toHaveBeenCalledTimes(1);
    expect(deleteOrganization).toHaveBeenCalledWith(ORG_ID);
  });

  test("should ask assertDeletable before the cleanup and again in the delete's transaction", async () => {
    // Setup
    const { service, calls } = build();
    const assertDeletable = vi.fn(async (tx?: unknown) => {
      calls.push(tx ? "assert-in-tx" : "assert");
    });

    // Action
    await service.deleteOrganization(ORG_ID, assertDeletable);

    // Assert
    expect(calls).toEqual(["assert", "honey-tokens", "tx", "assert-in-tx", "delete"]);
    expect(assertDeletable).toHaveBeenLastCalledWith(TX);
  });

  test("should delete nothing when assertDeletable refuses in the delete's transaction", async () => {
    // Setup
    const { service, deleteOrganization } = build();
    const assertDeletable = vi.fn(async (tx?: unknown) => {
      if (tx) throw new Error("not deletable");
    });

    // Action
    const result = service.deleteOrganization(ORG_ID, assertDeletable);

    // Assert
    await expect(result).rejects.toThrow("not deletable");
    expect(deleteOrganization).not.toHaveBeenCalled();
  });

  test("should delete an org holding a legacy project without asking for its project bot", async () => {
    // Setup
    const { service, folderDAL, reminderService, deleteOrganization } = build([
      { id: "legacy-project", version: 2 },
      { id: "v3-project", version: 3 }
    ]);

    // Action
    await service.deleteOrganization(ORG_ID);

    // Assert
    expect(folderDAL.findByProjectId).toHaveBeenCalledTimes(1);
    expect(folderDAL.findByProjectId).toHaveBeenCalledWith("legacy-project");
    expect(reminderService.deleteReminderBySecretId).toHaveBeenCalledWith("legacy-secret", "legacy-project");
    expect(deleteOrganization).toHaveBeenCalledWith(ORG_ID);
  });
});
