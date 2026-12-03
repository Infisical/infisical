import { describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { userServiceFactory } from "./user-service";

let isSmtpConfigured = true;

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com", isSmtpConfigured })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const USER_ID = "11111111-1111-1111-1111-111111111111";

const user = {
  id: USER_ID,
  username: "alice@corp.com",
  email: "alice@corp.com",
  authMethods: ["email"]
};

const deleteActor = {
  principal: { type: ActorType.USER, id: USER_ID, authMethod: AuthMethod.EMAIL },
  org: { id: "org-1" }
} as unknown as TActorContext;

type TLastAdminOrg = { id: string; name: string; rootOrgId: string | null };

const buildDeleteUserService = (
  lastMemberOrgs: { id: string; name: string }[],
  lastAdminOrgs: TLastAdminOrg[] = []
) => {
  isSmtpConfigured = true;
  const calls: string[] = [];
  const tx = { raw: vi.fn() };

  const orgDeletionService = {
    deleteOrganization: vi.fn(async (orgId: string) => {
      calls.push(`deleteOrganization:${orgId}`);
      return { id: orgId };
    })
  };
  const userDAL = {
    findById: vi.fn().mockResolvedValue({ ...user, superAdmin: false }),
    find: vi.fn().mockResolvedValue([]),
    transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(tx)),
    deleteById: vi.fn(async () => {
      calls.push("deleteUser");
      return user;
    })
  };
  const orgDAL = {
    findOrgsWhereUserIsLastMember: vi.fn().mockResolvedValue(lastMemberOrgs),
    lockOrgTreeAccessForDeletion: vi.fn()
  };
  const membershipUserDAL = {
    find: vi.fn().mockResolvedValue([]),
    findOrgsWhereUserIsLastAdmin: vi.fn().mockResolvedValue(lastAdminOrgs)
  };

  const orgPermissionService = { getOrgPermission: vi.fn().mockResolvedValue({}) };
  const actorContextService = {
    forPrincipal: vi.fn(async ({ principal, orgId }: { principal: unknown; orgId: string }) => ({
      principal,
      org: { id: orgId }
    }))
  };
  const ssoSessionService = { findSsoSessionRefusal: vi.fn().mockResolvedValue(null) };

  const service = userServiceFactory({
    userDAL,
    orgDAL,
    orgDeletionService,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    membershipUserDAL,
    pamSessionDAL: { findLiveByOrgAndUserIds: vi.fn().mockResolvedValue([]) },
    alertChannelRecipientDAL: { deleteByPrincipals: vi.fn() },
    usageMeteringService: { emit: vi.fn() },
    smtpService: { sendMail: vi.fn().mockResolvedValue(undefined) }
  } as unknown as Parameters<typeof userServiceFactory>[0]);

  return {
    service,
    calls,
    orgDAL,
    orgDeletionService,
    orgPermissionService,
    ssoSessionService,
    userDAL,
    membershipUserDAL,
    tx
  };
};

describe("deleteUser last member organizations", () => {
  test("refuses without confirmed organizations and names them", async () => {
    const { service, orgDeletionService, userDAL } = buildDeleteUserService([{ id: "org-1", name: "Acme" }]);

    await expect(service.deleteUser(USER_ID, { actor: deleteActor })).rejects.toThrow(
      /last member of the organization 'Acme'/
    );
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("deletes the confirmed organizations before the user", async () => {
    const { service, calls, orgDAL } = buildDeleteUserService([
      { id: "org-1", name: "Acme" },
      { id: "org-2", name: "Beta" }
    ]);

    await service.deleteUser(USER_ID, {
      actor: deleteActor,
      lastMemberOrganizationIds: ["org-2", "org-1"]
    });

    expect(orgDAL.findOrgsWhereUserIsLastMember).toHaveBeenCalledWith(USER_ID);
    expect(calls).toEqual(["deleteOrganization:org-1", "deleteOrganization:org-2", "deleteUser"]);
  });

  test.each([
    ["an organization the caller never saw", ["org-1"]],
    ["an organization that is no longer theirs alone", ["org-1", "org-2", "org-3"]],
    ["a different organization", ["org-1", "org-3"]]
  ])("refuses and deletes nothing when the server list has %s", async (_, confirmed) => {
    const { service, orgDeletionService, userDAL } = buildDeleteUserService([
      { id: "org-1", name: "Acme" },
      { id: "org-2", name: "Beta" }
    ]);

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: confirmed })
    ).rejects.toThrow(/have changed.*'Acme', 'Beta'.*nothing was deleted/);
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("refuses confirmed organizations once the caller is no longer the last member of any", async () => {
    const { service, orgDeletionService, userDAL } = buildDeleteUserService([]);

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: ["org-1"] })
    ).rejects.toThrow(/no longer the last member/);
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("refuses the only server admin before touching any organization", async () => {
    const { service, orgDeletionService, userDAL } = buildDeleteUserService([{ id: "org-1", name: "Acme" }]);
    userDAL.findById.mockResolvedValue({ ...user, superAdmin: true });
    userDAL.find.mockResolvedValue([{ id: USER_ID }]);

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: ["org-1"] })
    ).rejects.toThrow(/only server admin/);
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("refuses and deletes nothing when the session does not satisfy an organization's SSO", async () => {
    const { service, orgDeletionService, orgPermissionService, ssoSessionService, userDAL } = buildDeleteUserService([
      { id: "org-1", name: "Acme" },
      { id: "org-2", name: "Beta" }
    ]);
    ssoSessionService.findSsoSessionRefusal.mockImplementation(async ({ org }: { org: { id: string } }) =>
      org.id === "org-2" ? { message: "Login with SAML SSO to access this resource." } : null
    );

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: ["org-1", "org-2"] })
    ).rejects.toThrow(/cannot delete the organization 'Beta'.*SAML SSO.*nothing was deleted/);
    expect(orgPermissionService.getOrgPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({
          principal: deleteActor.principal,
          org: { id: "org-2" }
        }) as unknown
      })
    );
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("keeps an organization someone joined after the list was read, and the account with it", async () => {
    const { service, orgDAL, orgDeletionService, userDAL, tx } = buildDeleteUserService([
      { id: "org-1", name: "Acme" }
    ]);
    orgDeletionService.deleteOrganization.mockImplementation(
      async (orgId: string, assertDeletable?: (trx?: unknown) => Promise<void>) => {
        await assertDeletable?.();
        await assertDeletable?.(tx);
        return { id: orgId };
      }
    );
    orgDAL.findOrgsWhereUserIsLastMember
      .mockResolvedValueOnce([{ id: "org-1", name: "Acme" }])
      .mockResolvedValueOnce([{ id: "org-1", name: "Acme" }])
      .mockResolvedValueOnce([]);

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: ["org-1"] })
    ).rejects.toThrow(/Another member joined the organization 'Acme'/);
    expect(orgDAL.lockOrgTreeAccessForDeletion).toHaveBeenCalledWith("org-1", tx);
    expect(orgDAL.findOrgsWhereUserIsLastMember).toHaveBeenLastCalledWith(USER_ID, tx);
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("keeps the account when an organization fails to delete", async () => {
    const { service, orgDeletionService, userDAL } = buildDeleteUserService([{ id: "org-1", name: "Acme" }]);
    orgDeletionService.deleteOrganization.mockRejectedValueOnce(new Error("boom"));

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: ["org-1"] })
    ).rejects.toThrow("boom");
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });
});

describe("deleteUser last admin organizations", () => {
  test("refuses and deletes nothing while the user is the only admin of an org with other members", async () => {
    const { service, orgDeletionService, userDAL } = buildDeleteUserService(
      [{ id: "org-1", name: "Acme" }],
      [{ id: "org-2", name: "Beta", rootOrgId: null }]
    );

    await expect(
      service.deleteUser(USER_ID, { actor: deleteActor, lastMemberOrganizationIds: ["org-1"] })
    ).rejects.toThrow(/only admin of the organization 'Beta'/);
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });

  test("ignores orgs and sub-orgs deleted with the account", async () => {
    const { service, calls } = buildDeleteUserService(
      [{ id: "org-1", name: "Acme" }],
      [
        { id: "org-1", name: "Acme", rootOrgId: null },
        { id: "sub-1", name: "Acme Team", rootOrgId: "org-1" }
      ]
    );

    const eligibility = await service.getMyDeletionEligibility(USER_ID);
    expect(eligibility).toEqual({
      canDelete: true,
      isOnlyServerAdmin: false,
      lastMemberOrganizations: [{ id: "org-1", name: "Acme" }],
      lastAdminOrganizations: []
    });
    expect(calls).toEqual([]);
  });

  test("reports sub-orgs the user is the only admin of", async () => {
    const { service } = buildDeleteUserService([], [{ id: "sub-1", name: "Acme Team", rootOrgId: "org-1" }]);

    await expect(service.getMyDeletionEligibility(USER_ID)).resolves.toMatchObject({
      canDelete: false,
      lastAdminOrganizations: [{ id: "sub-1", name: "Acme Team" }]
    });
  });

  test("rechecks under the org locks and keeps the account if another admin was removed meanwhile", async () => {
    const { service, membershipUserDAL, userDAL, tx } = buildDeleteUserService([]);
    membershipUserDAL.find.mockResolvedValue([{ scopeOrgId: "org-b" }, { scopeOrgId: "org-a" }]);
    membershipUserDAL.findOrgsWhereUserIsLastAdmin
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "org-a", name: "Acme", rootOrgId: null }]);

    await expect(service.deleteUser(USER_ID, { actor: deleteActor })).rejects.toThrow(
      /now the only admin of the organization 'Acme'/
    );
    expect(tx.raw).toHaveBeenCalledTimes(2);
    expect(membershipUserDAL.findOrgsWhereUserIsLastAdmin).toHaveBeenLastCalledWith(USER_ID, tx);
    expect(userDAL.deleteById).not.toHaveBeenCalled();
  });
});
