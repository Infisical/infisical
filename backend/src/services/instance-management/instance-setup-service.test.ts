import { InstanceSetupPlan } from "@app/domains/platform/instance-management/ce/module";

import { instanceSetupServiceFactory } from "./instance-setup-service";

const client = { ip: "127.0.0.1", userAgent: "vitest" };

const arrange = () => {
  const steps: string[] = [];
  const tx = { executionPromise: Promise.resolve() };
  const admin = { id: "admin-1", username: "ada@example.com" };
  const setup = {
    createFirstAdmin: vi.fn(async () => {
      steps.push("admin");
      return admin;
    }),
    complete: vi.fn(async () => {
      steps.push("complete");
    }),
    completeWithAdminIdentity: vi.fn(async () => {
      steps.push("complete with identity");
      return { identity: { id: "identity-1" }, accessToken: "token" };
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
    }),
    signAdminIn: vi.fn(async () => {
      steps.push("sign in");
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

test("setup from the console runs in one transaction, then finishes and signs the admin in after it", async () => {
  const { service, steps, tx, instanceSetupService, orgService } = arrange();

  const result = await service.setUpFromConsole({ plan, client });

  expect(steps).toEqual(["prepare", "begin", "admin", "org", "complete", "commit", "finish", "sign in"]);
  expect(orgService.createOrganization).toHaveBeenCalledWith({ userId: "admin-1", orgName: "Analytical" }, tx);
  expect(instanceSetupService.finish).toHaveBeenCalledWith({ organizationId: "org-1" });
  expect(instanceSetupService.signAdminIn).toHaveBeenCalledWith({ adminUserId: "admin-1", client });
  expect(result).toMatchObject({ user: { id: "admin-1" }, organization: { id: "org-1" }, tokens: { access: "a" } });
});

test("bootstrap creates the admin identity in the same transaction and signs nobody in", async () => {
  const { service, steps, setup } = arrange();

  const result = await service.bootstrap({ plan });

  expect(steps).toEqual(["prepare", "begin", "admin", "org", "complete with identity", "commit", "finish"]);
  expect(setup.completeWithAdminIdentity).toHaveBeenCalledWith({ organizationId: "org-1" });
  expect(result).toMatchObject({ user: { id: "admin-1" }, adminIdentity: { accessToken: "token" } });
});

test("setup opens no transaction when it is refused", async () => {
  const { service, instanceSetupService, orgDAL } = arrange();
  instanceSetupService.prepare.mockRejectedValue(new Error("Instance has already been set up"));

  await expect(service.setUpFromConsole({ plan, client })).rejects.toThrow("Instance has already been set up");
  expect(orgDAL.transaction).not.toHaveBeenCalled();
});
