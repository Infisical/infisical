import { expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeAlertRecipientService } from "@app/domains/platform/alerting/ce/testing/fake-alert-recipient-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { breachedRangeResponse } from "@app/lib/validator/breached-password.test-utils";

import { superAdminServiceFactory } from "./super-admin-service";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SALT_ROUNDS: 4, BREACHED_PASSWORD_CHECK_ENABLED: true })
}));
vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { get: mocks.get }
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const BREACHED_PASSWORD = "Breached-Password-7!";

test("admin signup refuses a breached password before creating the account", async () => {
  mocks.get.mockResolvedValue(breachedRangeResponse(BREACHED_PASSWORD));
  const userDAL = { findOne: vi.fn().mockResolvedValue(undefined), transaction: vi.fn() };
  const service = superAdminServiceFactory({ userDAL } as never);

  await expect(
    service.adminSignUp({
      email: "admin@example.com",
      password: BREACHED_PASSWORD,
      firstName: "Ada",
      ip: "127.0.0.1",
      userAgent: "vitest"
    })
  ).rejects.toThrow("known data breach");
  expect(userDAL.transaction).not.toHaveBeenCalled();
});

test("admin signup stops if the instance was set up during the breach lookup", async () => {
  const instanceConfigService = new FakeInstanceConfigService();
  mocks.get.mockImplementation(async () => {
    await instanceConfigService.within().completeSetup({ closeSignUp: false });
    await instanceConfigService.refreshSharedCopy();
    return { data: "" };
  });
  const userDAL = { findOne: vi.fn().mockResolvedValue(undefined), transaction: vi.fn() };
  const service = superAdminServiceFactory({ userDAL, instanceConfigService } as never);

  await expect(
    service.adminSignUp({
      email: "admin@example.com",
      password: "Not-In-The-List-7!",
      firstName: "Ada",
      ip: "127.0.0.1",
      userAgent: "vitest"
    })
  ).rejects.toThrow("Admin account has already been set up");
  expect(userDAL.transaction).not.toHaveBeenCalled();
});

const arrangeUserDeletion = () => {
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
  const service = superAdminServiceFactory({
    accountDeletionService,
    userDAL,
    membershipUserDAL,
    alertRecipientService,
    usageMeteringService,
    pamSessionDAL: { findLiveByOrgAndUserIds: vi.fn().mockResolvedValue([]) },
    gatewayConnectionService: {}
  } as never);
  return { service, tx, accountDeletionService, userDAL, deleteUsers, alertRecipientService, usageMeteringService };
};

test("deleting a user deletes nothing when User Accounts refuses it", async () => {
  const { service, accountDeletionService, userDAL } = arrangeUserDeletion();
  accountDeletionService.authorizeAdminDeletion.mockRejectedValue(
    new RuleViolationError({
      message: "Cannot delete the only server admin on this instance. Add another server admin to delete this user."
    })
  );

  const deleteOne = service.deleteUser("admin-1");
  const deleteMany = service.deleteUsers(["admin-1"]);

  await expect(deleteOne).rejects.toBeInstanceOf(RuleViolationError);
  await expect(deleteMany).rejects.toThrow("Cannot delete the only server admin");
  expect(accountDeletionService.authorizeAdminDeletion.mock.calls).toEqual([
    [{ userId: "admin-1" }],
    [{ userIds: ["admin-1"] }]
  ]);
  expect(userDAL.transaction).not.toHaveBeenCalled();
});

test("deleting users returns the deleted rows and drops their alert recipients in the same transaction", async () => {
  const { service, deleteUsers, alertRecipientService, usageMeteringService } = arrangeUserDeletion();

  const one = await service.deleteUser("user-1");
  const many = await service.deleteUsers(["user-2", "user-3"]);

  expect(one).toEqual({ id: "user-1", username: "user-1@example.com" });
  expect(many.map((user) => user.id)).toEqual(["user-2", "user-3"]);
  expect(deleteUsers.mock.calls).toEqual([[["user-1"]], [["user-2", "user-3"]]]);
  expect(alertRecipientService.deletedByPrincipals).toMatchObject([
    { principalType: "user", principalIds: ["user-1"] },
    { principalType: "user", principalIds: ["user-2", "user-3"] }
  ]);
  expect(alertRecipientService.deletedByPrincipals.every(({ transaction }) => transaction !== null)).toBe(true);
  expect(usageMeteringService.emit).toHaveBeenCalledTimes(8);
});
