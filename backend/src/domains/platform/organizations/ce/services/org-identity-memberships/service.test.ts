import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { actorContext, actorOrg, userPrincipal } from "../../testing/actor-context-fixture";
import { buildOrganizations } from "../../testing/build-organizations";

const member = (role: string) => ({ role, isTemporary: false });

// Root org plus a sub-org. The acting user is root admin unless a test says otherwise.
const arrange = async ({ actorRole = OrgMembershipRole.Admin }: { actorRole?: string } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgIdentityMembershipService } = buildOrganizations({ ...accessControl, licenseService });
  const root = actorOrg({ shouldUseNewPrivilegeSystem: true });
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const actorId = randomUUID();
  const addUser = async (orgId: string, role: string, userId = randomUUID()) => {
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }]
    });
    return { userId };
  };
  await addUser(root.id, actorRole, actorId);
  const principal = userPrincipal({ id: actorId });
  const memberOf = (orgId: string, actor: Actor) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, actor);
  return {
    ...accessControl,
    service: orgIdentityMembershipService!,
    root,
    subOrg,
    actorId,
    addUser,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg }),
    memberOf
  };
};

describe("OrgIdentityMembershipService", () => {
  test("should refuse a caller without the identity permission before checking the identity", async () => {
    // Setup
    const { service, root, addUser } = await arrange({ actorRole: OrgMembershipRole.Member });
    const caller = await addUser(root.id, OrgMembershipRole.NoAccess);
    const assertIdentity = vi.fn();

    // Action
    const result = service.authorizeIdentityAdd({
      actor: actorContext({ principal: userPrincipal({ id: caller.userId }), org: root }),
      identityId: randomUUID(),
      roles: [member(OrgMembershipRole.Member)],
      assertIdentity
    });

    // Assert
    await expect(result).rejects.toThrow();
    expect(assertIdentity).not.toHaveBeenCalled();
  });

  test("should refuse linking an identity without link-identity on the root before checking the identity", async () => {
    // Setup
    const { service, inSubOrg, subOrg, addUser, actorId } = await arrange({ actorRole: OrgMembershipRole.Member });
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);
    const assertIdentity = vi.fn();

    // Action
    const result = service.authorizeIdentityAdd({
      actor: inSubOrg(),
      identityId: randomUUID(),
      roles: [member(OrgMembershipRole.Member)],
      assertIdentity
    });

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
    expect(assertIdentity).not.toHaveBeenCalled();
  });

  test("should add an identity once and refuse it as a member the second time", async () => {
    // Setup
    const { service, inSubOrg, subOrg, addUser, actorId, memberOf, transactionRunner } = await arrange();
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);
    const identityId = randomUUID();
    const addition = await service.authorizeIdentityAdd({
      actor: inSubOrg(),
      identityId,
      roles: [member(OrgMembershipRole.Member)],
      assertIdentity: () => undefined
    });
    await transactionRunner.run(({ tx }) => service.within(tx).addMember(addition));

    // Action
    const again = transactionRunner.run(({ tx }) => service.within(tx).addMember(addition));

    // Assert
    await expect(again).rejects.toThrow("Identity is already a member");
    expect(await memberOf(subOrg.id, Actor.identity(identityId))).not.toBeNull();
  });

  test("should refuse only temporary roles before saying the identity isn't a member", async () => {
    // Setup
    const { service, inRoot } = await arrange();

    // Action
    const result = service.authorizeIdentityUpdate({
      actor: inRoot(),
      identityId: randomUUID(),
      roles: [
        { role: OrgMembershipRole.Member, isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: "now" }
      ],
      assertIdentity: () => undefined,
      findIdentityOrgId: async () => undefined
    });

    // Assert
    await expect(result).rejects.toThrow("Identity must have at least one permanent role");
  });

  test("should refuse changing a linked identity's roles without link-identity on the root", async () => {
    // Setup
    const { service, inSubOrg, subOrg, root, addUser, actorId } = await arrange({
      actorRole: OrgMembershipRole.Member
    });
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);

    // Action
    const result = service.authorizeIdentityUpdate({
      actor: inSubOrg(),
      identityId: randomUUID(),
      roles: [member(OrgMembershipRole.Member)],
      assertIdentity: () => undefined,
      findIdentityOrgId: async () => root.id
    });

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
  });

  test("should refuse unlinking an identity without link-identity on the root before checking the identity", async () => {
    // Setup
    const { service, inSubOrg, subOrg, addUser, actorId } = await arrange({ actorRole: OrgMembershipRole.Member });
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);
    const assertIdentity = vi.fn();

    // Action
    const result = service.authorizeIdentityRemoval({ actor: inSubOrg(), identityId: randomUUID(), assertIdentity });

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
    expect(assertIdentity).not.toHaveBeenCalled();
  });

  test("should refuse removing an identity that isn't a member", async () => {
    // Setup
    const { service, inSubOrg, subOrg, addUser, actorId } = await arrange();
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);

    // Action
    const result = service.authorizeIdentityRemoval({
      actor: inSubOrg(),
      identityId: randomUUID(),
      assertIdentity: () => undefined
    });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Identity doesn't have membership" }));
  });
});
