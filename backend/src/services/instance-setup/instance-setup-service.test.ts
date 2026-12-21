import { InstanceSetupPlan } from "@app/domains/platform/instance-management/ce/module";

import { instanceSetupServiceFactory } from "./instance-setup-service";

const client = { ip: "127.0.0.1", userAgent: "vitest" };

const arrange = () => {
  const steps: string[] = [];
  const tx = { executionPromise: Promise.resolve() };
  const admin = { id: "admin-1", toJSON: () => ({ id: "admin-1", username: "ada@example.com" }) };
  const setup = {
    createFirstAdmin: vi.fn(async () => {
      steps.push("admin");
      return admin;
    }),
    complete: vi.fn(async () => {
      steps.push("complete");
      return null;
    })
  };
  const instanceSetupService = {
    prepare: vi.fn(async (plan: InstanceSetupPlan) => {
      steps.push("prepare");
      return { plan, hashedPassword: "hash" };
    }),
    within: vi.fn(() => setup),
    finish: vi.fn(async () => {
      steps.push("finish");
      return { access: "a", refresh: "r", tokenVersionId: "v" };
    })
  };
  const orgService = {
    createOrganization: vi.fn(async () => {
      steps.push("org");
      return { id: "org-1", name: "Analytical" };
    })
  };
  const orgDAL = {
    transaction: vi.fn(async (cb: (trx: unknown) => Promise<unknown>) => {
      steps.push("begin");
      const result = await cb(tx);
      steps.push("commit");
      return result;
    })
  };
  const service = instanceSetupServiceFactory({ instanceSetupService, orgService, orgDAL } as never);
  return { service, steps, tx, setup, instanceSetupService, orgService, orgDAL };
};

const plan = InstanceSetupPlan.forConsole({
  email: "ada@example.com",
  password: "pw",
  firstName: "Ada",
  organizationName: "Analytical"
});

test("setup creates the admin, the organization and the completion in one transaction, then finishes after it", async () => {
  const { service, steps, tx, setup, instanceSetupService, orgService } = arrange();

  const result = await service.setUp({ plan, client });

  expect(steps).toEqual(["prepare", "begin", "admin", "org", "complete", "commit", "finish"]);
  expect(orgService.createOrganization).toHaveBeenCalledWith({ userId: "admin-1", orgName: "Analytical" }, tx);
  expect(setup.complete).toHaveBeenCalledWith({ plan, organizationId: "org-1" });
  expect(instanceSetupService.finish).toHaveBeenCalledWith({
    plan,
    adminUserId: "admin-1",
    organizationId: "org-1",
    client
  });
  expect(result).toMatchObject({
    user: { id: "admin-1" },
    organization: { id: "org-1" },
    adminIdentity: null,
    tokens: { access: "a" }
  });
});

test("setup opens no transaction when it is refused", async () => {
  const { service, instanceSetupService, orgDAL } = arrange();
  instanceSetupService.prepare.mockRejectedValue(new Error("Instance has already been set up"));

  await expect(service.setUp({ plan, client })).rejects.toThrow("Instance has already been set up");
  expect(orgDAL.transaction).not.toHaveBeenCalled();
});
