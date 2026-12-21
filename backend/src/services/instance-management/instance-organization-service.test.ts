import { instanceOrganizationServiceFactory } from "./instance-organization-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const ORG = { id: "00000000-0000-4000-8000-000000000001", name: "Acme" };

const arrange = () => {
  const steps: string[] = [];
  const tx = { executionPromise: Promise.resolve() };
  const invite = { emails: ["ada@example.com"] };
  const admins = [{ id: "user-1" }];
  const inviteAdmins = vi.fn(async () => {
    steps.push("invite");
    return admins;
  });
  const instanceOrganizationService = {
    authorizeCreate: vi.fn(async () => {
      steps.push("authorize");
      return invite;
    }),
    within: vi.fn(() => ({ inviteAdmins })),
    finishCreate: vi.fn(async () => {
      steps.push("finish");
    })
  };
  const orgService = {
    createOrganization: vi.fn(async () => {
      steps.push("org");
      return ORG;
    })
  };
  const orgDAL = {
    transaction: vi.fn(async (cb: (trx: unknown) => Promise<unknown>) => {
      steps.push("begin");
      const result = await cb(tx);
      steps.push("commit");
      return result;
    }),
    findOrganizationsByFilter: vi.fn().mockResolvedValue({ organizations: [], total: 0 })
  };
  const membershipUserDAL = { findOne: vi.fn() };
  const membershipRoleDAL = { findOne: vi.fn() };
  const service = instanceOrganizationServiceFactory({
    instanceOrganizationService,
    orgService,
    orgDAL,
    membershipUserDAL,
    membershipRoleDAL
  } as never);
  return {
    service,
    steps,
    tx,
    invite,
    admins,
    inviteAdmins,
    instanceOrganizationService,
    orgService,
    orgDAL,
    membershipUserDAL,
    membershipRoleDAL
  };
};

test("creating an organization invites its admins in the transaction that creates it, then finishes after it", async () => {
  const { service, steps, tx, invite, admins, inviteAdmins, instanceOrganizationService, orgService } = arrange();

  const organization = await service.createOrganization({
    name: "Acme",
    inviteAdminEmails: ["ada@example.com"],
    inviterUserId: "root"
  });

  expect(steps).toEqual(["authorize", "begin", "org", "invite", "commit", "finish"]);
  expect(orgService.createOrganization).toHaveBeenCalledWith({ orgName: "Acme" }, tx);
  expect(inviteAdmins).toHaveBeenCalledWith({ organizationId: ORG.id, invite });
  expect(instanceOrganizationService.finishCreate).toHaveBeenCalledWith({
    organization: ORG,
    admins,
    inviterUserId: "root"
  });
  expect(organization).toBe(ORG);
});

test("creating an organization opens no transaction when it is refused", async () => {
  const { service, instanceOrganizationService, orgDAL } = arrange();
  instanceOrganizationService.authorizeCreate.mockRejectedValue(new Error("not supported for cloud instances"));

  const result = service.createOrganization({ name: "Acme", inviteAdminEmails: ["a@example.com"], inviterUserId: "r" });

  await expect(result).rejects.toThrow("not supported for cloud instances");
  expect(orgDAL.transaction).not.toHaveBeenCalled();
});

test("listing organizations sorts by name", async () => {
  const { service, orgDAL } = arrange();

  await service.listOrganizations({ offset: 20, limit: 10, searchTerm: "ac" });

  expect(orgDAL.findOrganizationsByFilter).toHaveBeenCalledWith({
    offset: 20,
    limit: 10,
    searchTerm: "ac",
    sortBy: "name"
  });
});

test("an admin cannot remove their own membership from the admin console", async () => {
  const { service, membershipUserDAL } = arrange();
  membershipUserDAL.findOne.mockResolvedValue({ id: "membership-1", actorUserId: "root" });

  const result = service.removeMember({
    organizationId: ORG.id,
    membershipId: "membership-1",
    actor: { type: "user", id: "root" } as never
  });

  await expect(result).rejects.toThrow(
    "You cannot remove yourself from the organization from the instance management panel."
  );
});

test("removing a membership that does not exist is refused, for a user admin and for a machine identity admin", async () => {
  const { service, membershipUserDAL, membershipRoleDAL } = arrange();
  membershipUserDAL.findOne.mockResolvedValue(undefined);
  membershipRoleDAL.findOne.mockResolvedValue(undefined);
  const target = { organizationId: ORG.id, membershipId: "missing" };

  const asUser = service.removeMember({ ...target, actor: { type: "user", id: "root" } as never });
  const asIdentity = service.removeMember({ ...target, actor: { type: "identity", id: "machine" } as never });

  await expect(asUser).rejects.toThrow("Organization membership not found");
  await expect(asIdentity).rejects.toThrow("Membership role not found");
});
