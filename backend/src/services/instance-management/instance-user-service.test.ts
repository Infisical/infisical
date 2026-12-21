import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeAlertRecipientService } from "@app/domains/platform/alerting/ce/testing/fake-alert-recipient-service";

import { instanceUserServiceFactory } from "./instance-user-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const arrange = () => {
  const tx = { executionPromise: Promise.resolve() };
  const deleteUsers = vi.fn(async (userIds: string[]) =>
    userIds.map((id) => ({ toJSON: () => ({ id, username: `${id}@example.com` }) }))
  );
  const accountDeletionService = {
    authorizeAdminDeletion: vi.fn().mockResolvedValue(undefined),
    within: vi.fn(() => ({ deleteUsers }))
  };
  const userDAL = { transaction: vi.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(tx)) };
  const membershipUserDAL = { find: vi.fn().mockResolvedValue([{ scopeOrgId: "org-1" }]) };
  const alertRecipientService = new FakeAlertRecipientService();
  const usageMeteringService = { emit: vi.fn() };
  const service = instanceUserServiceFactory({
    accountDeletionService,
    userDAL,
    membershipUserDAL,
    alertRecipientService,
    usageMeteringService,
    pamSessionDAL: { findLiveByOrgAndUserIds: vi.fn().mockResolvedValue([]) },
    gatewayConnectionService: {}
  } as never);
  return { service, accountDeletionService, userDAL, deleteUsers, alertRecipientService, usageMeteringService };
};

test("deleting users deletes nothing when User Accounts refuses it, asked as one user or as several", async () => {
  const { service, accountDeletionService, userDAL } = arrange();
  accountDeletionService.authorizeAdminDeletion.mockRejectedValue(
    new RuleViolationError({
      message: "Cannot delete the only server admin on this instance. Add another server admin to delete this user."
    })
  );

  const deleteOne = service.deleteUsers({ userId: "admin-1" });
  const deleteMany = service.deleteUsers({ userIds: ["admin-1"] });

  await expect(deleteOne).rejects.toBeInstanceOf(RuleViolationError);
  await expect(deleteMany).rejects.toThrow("Cannot delete the only server admin");
  expect(accountDeletionService.authorizeAdminDeletion.mock.calls).toEqual([
    [{ userId: "admin-1" }],
    [{ userIds: ["admin-1"] }]
  ]);
  expect(userDAL.transaction).not.toHaveBeenCalled();
});

test("deleting users returns the deleted rows and drops their alert recipients in the same transaction", async () => {
  const { service, deleteUsers, alertRecipientService, usageMeteringService } = arrange();

  const one = await service.deleteUsers({ userId: "user-1" });
  const many = await service.deleteUsers({ userIds: ["user-2", "user-3"] });

  expect(one).toEqual([{ id: "user-1", username: "user-1@example.com" }]);
  expect(many.map((user) => user.id)).toEqual(["user-2", "user-3"]);
  expect(deleteUsers.mock.calls).toEqual([[["user-1"]], [["user-2", "user-3"]]]);
  expect(alertRecipientService.deletedByPrincipals).toMatchObject([
    { principalType: "user", principalIds: ["user-1"] },
    { principalType: "user", principalIds: ["user-2", "user-3"] }
  ]);
  expect(alertRecipientService.deletedByPrincipals.every(({ transaction }) => transaction !== null)).toBe(true);
  expect(usageMeteringService.emit).toHaveBeenCalledTimes(8);
});
