import { describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { AlertPrincipalType } from "@app/domains/platform/alerting/ce/module";
import { FakeAlertRecipientService } from "@app/domains/platform/alerting/ce/testing/fake-alert-recipient-service";
import { Meter } from "@app/domains/platform/license/ce/module";
import { AccountDeletion } from "@app/domains/platform/user-accounts/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { userDeletionServiceFactory } from "./user-deletion-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const USER_ID = "11111111-1111-1111-1111-111111111111";

const user = { id: USER_ID, username: "alice@corp.com", email: "alice@corp.com" };

const deleteActor = {
  principal: { type: ActorType.USER, id: USER_ID, authMethod: AuthMethod.EMAIL },
  org: { id: "org-1" }
} as unknown as TActorContext;

const arrange = (lastMemberOrgs: { id: string; name: string }[] = []) => {
  const calls: string[] = [];
  const tx = { raw: vi.fn(), executionPromise: Promise.resolve() };

  const deleteUsers = vi.fn(async (userIds: string[]) => {
    calls.push("deleteUser");
    return userIds.map((id) => ({ toJSON: () => ({ ...user, id }) }));
  });
  const removeDuplicateAccounts = vi.fn().mockResolvedValue([]);
  const accountDeletionService = {
    authorizeSelfDeletion: vi.fn().mockResolvedValue(lastMemberOrgs),
    within: vi.fn(() => ({ deleteUsers, removeDuplicateAccounts }))
  };
  const orgDeletionService = {
    deleteOrganization: vi.fn(async (orgId: string) => {
      calls.push(`deleteOrganization:${orgId}`);
      return { id: orgId };
    })
  };
  const orgDAL = {
    findOrgsWhereUserIsLastMember: vi.fn().mockResolvedValue(lastMemberOrgs),
    lockOrgTreeAccessForDeletion: vi.fn()
  };
  const membershipUserDAL = {
    find: vi.fn().mockResolvedValue([]),
    findOrgsWhereUserIsLastAdmin: vi.fn().mockResolvedValue([])
  };
  const alertRecipientService = new FakeAlertRecipientService();
  const usageMeteringService = { emit: vi.fn() };
  const smtpService = { sendMail: vi.fn().mockResolvedValue(undefined) };

  const service = userDeletionServiceFactory({
    accountDeletionService,
    userDAL: { transaction: vi.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(tx)) },
    orgDAL,
    orgDeletionService,
    membershipUserDAL,
    smtpService,
    usageMeteringService,
    alertRecipientService,
    pamSessionDAL: { findLiveByOrgAndUserIds: vi.fn().mockResolvedValue([]) },
    gatewayConnectionService: {}
  } as unknown as Parameters<typeof userDeletionServiceFactory>[0]);

  return {
    service,
    calls,
    tx,
    accountDeletionService,
    deleteUsers,
    removeDuplicateAccounts,
    orgDAL,
    orgDeletionService,
    membershipUserDAL,
    alertRecipientService,
    usageMeteringService,
    smtpService
  };
};

describe("userDeletionService.deleteUser", () => {
  test("should delete nothing when User Accounts refuses the deletion", async () => {
    // Setup
    const { service, accountDeletionService, orgDeletionService, deleteUsers } = arrange();
    accountDeletionService.authorizeSelfDeletion.mockImplementation(async () =>
      AccountDeletion.assess({
        isOnlyServerAdmin: false,
        lastMemberOrgs: [{ id: "org-1", name: "Acme" }],
        lastAdminOrgs: []
      }).assertDeletable(undefined)
    );

    // Action
    const result = service.deleteUser({ actor: deleteActor });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/last member of the organization 'Acme'/);
    expect(orgDeletionService.deleteOrganization).not.toHaveBeenCalled();
    expect(deleteUsers).not.toHaveBeenCalled();
  });

  test("should delete the confirmed organizations before the user, then meter and mail", async () => {
    // Setup
    const {
      service,
      calls,
      accountDeletionService,
      membershipUserDAL,
      alertRecipientService,
      usageMeteringService,
      smtpService
    } = arrange([
      { id: "org-1", name: "Acme" },
      { id: "org-2", name: "Beta" }
    ]);
    membershipUserDAL.find.mockResolvedValue([{ scopeOrgId: "org-3" }]);

    // Action
    const deleted = await service.deleteUser({
      actor: deleteActor,
      lastMemberOrganizationIds: ["org-2", "org-1"]
    });

    // Assert
    expect(accountDeletionService.authorizeSelfDeletion).toHaveBeenCalledWith({
      actor: deleteActor,
      lastMemberOrganizationIds: ["org-2", "org-1"]
    });
    expect(calls).toEqual(["deleteOrganization:org-1", "deleteOrganization:org-2", "deleteUser"]);
    expect(deleted).toEqual(user);
    expect(alertRecipientService.deletedByPrincipals).toMatchObject([
      { principalType: AlertPrincipalType.User, principalIds: [USER_ID] }
    ]);
    expect(usageMeteringService.emit.mock.calls).toEqual([
      ["org-3", Meter.Identities],
      ["org-3", Meter.UserIdentities],
      ["org-3", Meter.SecretIdentities],
      ["org-3", Meter.PamIdentities]
    ]);
    expect(smtpService.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ recipients: [user.email], substitutions: { email: user.email } })
    );
  });

  test("should keep an organization someone joined after the list was read, and the account with it", async () => {
    // Setup
    const { service, orgDAL, orgDeletionService, deleteUsers, tx } = arrange([{ id: "org-1", name: "Acme" }]);
    orgDeletionService.deleteOrganization.mockImplementation(
      async (orgId: string, assertDeletable?: (trx?: unknown) => Promise<void>) => {
        await assertDeletable?.();
        await assertDeletable?.(tx);
        return { id: orgId };
      }
    );
    orgDAL.findOrgsWhereUserIsLastMember
      .mockResolvedValueOnce([{ id: "org-1", name: "Acme" }])
      .mockResolvedValueOnce([]);

    // Action
    const result = service.deleteUser({ actor: deleteActor, lastMemberOrganizationIds: ["org-1"] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/Another member joined the organization 'Acme'/);
    expect(orgDAL.lockOrgTreeAccessForDeletion).toHaveBeenCalledWith("org-1", tx);
    expect(orgDAL.findOrgsWhereUserIsLastMember).toHaveBeenLastCalledWith(USER_ID, tx);
    expect(deleteUsers).not.toHaveBeenCalled();
  });

  test("should keep the account when an organization fails to delete", async () => {
    // Setup
    const { service, orgDeletionService, deleteUsers } = arrange([{ id: "org-1", name: "Acme" }]);
    orgDeletionService.deleteOrganization.mockRejectedValueOnce(new Error("boom"));

    // Action
    const result = service.deleteUser({ actor: deleteActor, lastMemberOrganizationIds: ["org-1"] });

    // Assert
    await expect(result).rejects.toThrow("boom");
    expect(deleteUsers).not.toHaveBeenCalled();
  });

  test("should recheck under the sorted org locks and keep the account if another admin was removed meanwhile", async () => {
    // Setup
    const { service, membershipUserDAL, deleteUsers, tx } = arrange();
    membershipUserDAL.find.mockResolvedValue([{ scopeOrgId: "org-b" }, { scopeOrgId: "org-a" }]);
    membershipUserDAL.findOrgsWhereUserIsLastAdmin.mockResolvedValue([{ id: "org-a", name: "Acme", rootOrgId: null }]);

    // Action
    const result = service.deleteUser({ actor: deleteActor });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/now the only admin of the organization 'Acme'/);
    expect(tx.raw.mock.calls).toEqual([
      ["SELECT pg_advisory_xact_lock(?)", [PgSqlLock.LastAdminGuard("org", "org-a")]],
      ["SELECT pg_advisory_xact_lock(?)", [PgSqlLock.LastAdminGuard("org", "org-b")]]
    ]);
    expect(membershipUserDAL.findOrgsWhereUserIsLastAdmin).toHaveBeenLastCalledWith(USER_ID, tx);
    expect(deleteUsers).not.toHaveBeenCalled();
  });
});

describe("userDeletionService.removeMyDuplicateAccounts", () => {
  test("should drop the alert recipients of the accounts User Accounts removed", async () => {
    // Setup
    const { service, removeDuplicateAccounts, alertRecipientService } = arrange();
    removeDuplicateAccounts.mockResolvedValue(["dup-1", "dup-2"]);

    // Action
    await service.removeMyDuplicateAccounts("alice@corp.com", USER_ID);

    // Assert
    expect(removeDuplicateAccounts).toHaveBeenCalledWith({ userId: USER_ID, email: "alice@corp.com" });
    expect(alertRecipientService.deletedByPrincipals).toHaveLength(1);
    const [deletion] = alertRecipientService.deletedByPrincipals;
    expect(deletion).toMatchObject({ principalType: AlertPrincipalType.User, principalIds: ["dup-1", "dup-2"] });
    expect(deletion.transaction).not.toBeNull();
  });

  test("should leave alert recipients alone when there was no duplicate", async () => {
    // Setup
    const { service, alertRecipientService } = arrange();

    // Action
    await service.removeMyDuplicateAccounts("alice@corp.com", USER_ID);

    // Assert
    expect(alertRecipientService.deletedByPrincipals).toHaveLength(0);
  });
});
