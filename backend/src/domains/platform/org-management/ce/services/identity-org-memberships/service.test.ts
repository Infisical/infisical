import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { FakeAccessTokenService } from "@app/domains/platform/machine-identities/ce/testing/fake-access-token-service";
import { InMemoryIdentityStore } from "@app/domains/platform/machine-identities/ce/testing/in-memory-identity-store";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { TOrgManagementStores } from "../dependencies";
import { OrgIdentityListing } from "../identity-listings/listing";
import { IdentityOrgMembershipService } from "./service";

const member = [{ role: OrgMembershipRole.Member, isTemporary: false }];

// A root org and a sub-org the acting user administers. Identities live in memory; the listing reads are stubs.
const arrange = async ({
  actorRole = OrgMembershipRole.Admin,
  rootRole = actorRole
}: { actorRole?: string; rootRole?: string } = {}) => {
  const accessControl = buildAccessControl();
  const { organizationStore, orgIdentityMembershipService, orgPermissionService } = buildOrganizations({
    ...accessControl,
    licenseService: new FakeLicenseService()
  });
  const root = actorOrg();
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const actorId = randomUUID();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: root.id,
    actor: { userId: actorId },
    roles: [{ role: rootRole }]
  });
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: subOrg.id,
    actor: { userId: actorId },
    roles: [{ role: actorRole }]
  });

  const identityStore = new InMemoryIdentityStore();
  const addIdentity = async (input: { orgId: string; projectId?: string }) => {
    const identity = Identity.create({ name: `bot-${randomUUID()}`, ...input });
    await identityStore.insert(identity);
    return identity;
  };
  const identityService = {
    findById: (identityId: string) => identityStore.findById(identityId),
    findIdentityMembership: vi.fn(),
    listAvailableIdentities: vi.fn(),
    listLockedAuthMethods: vi.fn<(identityId: string) => Promise<string[]>>(async () => []),
    withLockedAuthMethods: async <T extends { identity: { id: string } }>(rows: T[]) =>
      Promise.all(
        rows.map(async (row) => ({
          ...row,
          identity: {
            ...row.identity,
            activeLockoutAuthMethods: await identityService.listLockedAuthMethods(row.identity.id)
          }
        }))
      )
  };
  const accessTokenService = new FakeAccessTokenService();
  const listing = { pageOrgMemberships: vi.fn<OrgIdentityListing["pageOrgMemberships"]>() };
  const service = new IdentityOrgMembershipService(
    orgPermissionService,
    orgIdentityMembershipService!,
    identityService,
    accessTokenService,
    new InMemoryTransactionRunner<TOrgManagementStores>({ snapshot: () => null, restore: () => {} }, (locks) => ({
      locks
    })),
    listing
  );
  const principal = userPrincipal({ id: actorId });
  const memberOf = (orgId: string, identityId: string) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.identity(identityId));
  return {
    ...accessControl,
    service,
    orgIdentityMembershipService: orgIdentityMembershipService!,
    identityService,
    listing,
    accessTokenService,
    root,
    subOrg,
    addIdentity,
    memberOf,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg })
  };
};

describe("IdentityOrgMembershipService.createMembership", () => {
  test("should add a root org identity to the sub-org and lift its org revocation after the add", async () => {
    // Setup
    const { service, accessTokenService, root, subOrg, addIdentity, memberOf, inSubOrg } = await arrange();
    const identity = await addIdentity({ orgId: root.id });
    accessTokenService.orgMembershipMarkers.add(`${identity.id}:${subOrg.id}`);

    // Action
    const membership = await service.createMembership({ actor: inSubOrg(), identityId: identity.id, roles: member });

    // Assert
    expect(membership.scopeOrgId).toBe(subOrg.id);
    expect(await memberOf(subOrg.id, identity.id)).not.toBeNull();
    expect(accessTokenService.orgMembershipMarkers.has(`${identity.id}:${subOrg.id}`)).toBe(false);
    expect(accessTokenService.bumpedVersions).toEqual([identity.id]);
  });

  test("should refuse an identity from another org", async () => {
    // Setup
    const { service, accessTokenService, addIdentity, inSubOrg } = await arrange();
    const identity = await addIdentity({ orgId: randomUUID() });

    // Action
    const result = service.createMembership({ actor: inSubOrg(), identityId: identity.id, roles: member });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Only identities from parent organization can be invited" })
    );
    expect(accessTokenService.bumpedVersions).toEqual([]);
  });

  test("should refuse an identity a project owns", async () => {
    // Setup
    const { service, root, addIdentity, inSubOrg } = await arrange();
    const identity = await addIdentity({ orgId: root.id, projectId: randomUUID() });

    // Action
    const result = service.createMembership({ actor: inSubOrg(), identityId: identity.id, roles: member });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Failed to create organization membership for a project scoped identity" })
    );
  });

  test("should answer an identity that doesn't exist as not found", async () => {
    // Setup
    const { service, inSubOrg } = await arrange();
    const identityId = randomUUID();

    // Action
    const result = service.createMembership({ actor: inSubOrg(), identityId, roles: member });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Machine identity with ID '${identityId}' not found` })
    );
  });

  test("should check the caller's permission before looking at the identity", async () => {
    // Setup
    const { service, inSubOrg } = await arrange({ actorRole: OrgMembershipRole.NoAccess });

    // Action
    const result = service.createMembership({ actor: inSubOrg(), identityId: randomUUID(), roles: member });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("IdentityOrgMembershipService.updateMembership", () => {
  const arrangeMember = async () => {
    const arranged = await arrange();
    const identity = await arranged.addIdentity({ orgId: arranged.root.id });
    await arranged.service.createMembership({ actor: arranged.inSubOrg(), identityId: identity.id, roles: member });
    arranged.accessTokenService.bumpedVersions.length = 0;
    return { ...arranged, identity };
  };

  test("should write an org revocation and bump when deactivating an active membership", async () => {
    // Setup
    const { service, accessTokenService, subOrg, identity, inSubOrg } = await arrangeMember();

    // Action
    await service.updateMembership({ actor: inSubOrg(), identityId: identity.id, roles: member, isActive: false });

    // Assert
    expect(accessTokenService.orgMembershipMarkers.has(`${identity.id}:${subOrg.id}`)).toBe(true);
    expect(accessTokenService.bumpedVersions).toEqual([identity.id]);
  });

  test("should lift the org revocation and bump when reactivating, never writing one", async () => {
    // Setup
    const { service, accessTokenService, subOrg, identity, inSubOrg } = await arrangeMember();
    await service.updateMembership({ actor: inSubOrg(), identityId: identity.id, roles: member, isActive: false });
    accessTokenService.bumpedVersions.length = 0;

    // Action
    await service.updateMembership({ actor: inSubOrg(), identityId: identity.id, roles: member, isActive: true });

    // Assert
    expect(accessTokenService.orgMembershipMarkers.has(`${identity.id}:${subOrg.id}`)).toBe(false);
    expect(accessTokenService.bumpedVersions).toEqual([identity.id]);
  });

  test("should touch no revocation when the active state doesn't change", async () => {
    // Setup
    const { service, accessTokenService, identity, inSubOrg } = await arrangeMember();

    // Action
    const membership = await service.updateMembership({
      actor: inSubOrg(),
      identityId: identity.id,
      roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }]
    });

    // Assert
    expect(membership.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
    expect(accessTokenService.orgMembershipMarkers.size).toBe(0);
    expect(accessTokenService.bumpedVersions).toEqual([]);
  });

  test("should decide from the state read under the row lock, not the one read before", async () => {
    // Setup
    const { service, orgIdentityMembershipService, membershipService, accessTokenService, subOrg, identity, inSubOrg } =
      await arrangeMember();
    const authorize = orgIdentityMembershipService.authorizeIdentityUpdate.bind(orgIdentityMembershipService);
    // Deactivated by a concurrent request after this one read the membership as active.
    orgIdentityMembershipService.authorizeIdentityUpdate = async (input) => {
      const change = await authorize(input);
      await membershipService.changeMembership({ membershipId: change.membershipId, isActive: false });
      return change;
    };

    // Action
    await service.updateMembership({ actor: inSubOrg(), identityId: identity.id, roles: member, isActive: true });

    // Assert
    expect(accessTokenService.orgMembershipMarkers.has(`${identity.id}:${subOrg.id}`)).toBe(false);
    expect(accessTokenService.bumpedVersions).toEqual([identity.id]);
  });

  test("should answer an identity that doesn't exist as not found", async () => {
    // Setup
    const { service, inSubOrg } = await arrange();
    const identityId = randomUUID();

    // Action
    const result = service.updateMembership({ actor: inSubOrg(), identityId, roles: member });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Machine identity with ID '${identityId}' not found` })
    );
  });

  test("should refuse to change a linked identity without link-identity on the root org, changing nothing", async () => {
    // Setup
    const { service, seed, root, subOrg, addIdentity, memberOf, inSubOrg } = await arrange({
      rootRole: OrgMembershipRole.Member
    });
    const identity = await addIdentity({ orgId: root.id });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: subOrg.id,
      actor: { identityId: identity.id },
      roles: [{ role: OrgMembershipRole.Member }]
    });

    // Action
    const result = service.updateMembership({
      actor: inSubOrg(),
      identityId: identity.id,
      roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }]
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await memberOf(subOrg.id, identity.id))?.boundedRoleSlugs()).toEqual([OrgMembershipRole.Member]);
  });

  test("should refuse an identity a project owns", async () => {
    // Setup
    const { service, root, addIdentity, inSubOrg } = await arrange();
    const identity = await addIdentity({ orgId: root.id, projectId: randomUUID() });

    // Action
    const result = service.updateMembership({ actor: inSubOrg(), identityId: identity.id, roles: member });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Failed to create organization membership for a project scoped identity" })
    );
  });
});

describe("IdentityOrgMembershipService.listMemberships", () => {
  test("should page the org's identity memberships with each identity's locked auth methods", async () => {
    // Setup
    const { service, identityService, listing, subOrg, inSubOrg } = await arrange();
    const doc = { id: "m1", identity: { id: "i1", name: "bot" }, roles: [] };
    listing.pageOrgMemberships.mockResolvedValue({ docs: [doc], totalCount: 7 } as never);
    identityService.listLockedAuthMethods.mockResolvedValue(["universal-auth"]);

    // Action
    const result = await service.listMemberships({
      actor: inSubOrg(),
      limit: 20,
      offset: 0,
      identityName: "bot",
      roles: ["member"]
    });

    // Assert
    expect(listing.pageOrgMemberships).toHaveBeenCalledWith({
      orgId: subOrg.id,
      limit: 20,
      offset: 0,
      name: "bot",
      roles: ["member"]
    });
    expect(result).toEqual({
      docs: [{ ...doc, identity: { ...doc.identity, activeLockoutAuthMethods: ["universal-auth"] } }],
      totalCount: 7
    });
  });

  test("should refuse a caller who can't read identities", async () => {
    // Setup
    const { service, listing, inSubOrg } = await arrange({ actorRole: OrgMembershipRole.NoAccess });

    // Action
    const result = service.listMemberships({ actor: inSubOrg() });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(listing.pageOrgMemberships).not.toHaveBeenCalled();
  });
});

describe("IdentityOrgMembershipService.getMembership", () => {
  test("should answer an identity without a membership in the org as not found", async () => {
    // Setup
    const { service, identityService, inSubOrg } = await arrange();
    identityService.findIdentityMembership.mockResolvedValue(null);

    // Action
    const result = service.getMembership({ actor: inSubOrg(), identityId: randomUUID() });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Identity membership not found" }));
  });
});

describe("IdentityOrgMembershipService.listAvailableIdentities", () => {
  test("should list none in a root org", async () => {
    // Setup
    const { service, identityService, inRoot } = await arrange();

    // Action
    const result = await service.listAvailableIdentities({ actor: inRoot() });

    // Assert
    expect(result).toEqual([]);
    expect(identityService.listAvailableIdentities).not.toHaveBeenCalled();
  });

  test("should list the root org's identities not yet in the sub-org", async () => {
    // Setup
    const { service, identityService, root, subOrg, inSubOrg } = await arrange();
    const available = [{ id: "i1", name: "bot", hasDeleteProtection: false }];
    identityService.listAvailableIdentities.mockResolvedValue(available);

    // Action
    const result = await service.listAvailableIdentities({ actor: inSubOrg() });

    // Assert
    expect(result).toEqual(available);
    expect(identityService.listAvailableIdentities).toHaveBeenCalledWith({
      scope: { scope: AccessScope.Organization, orgId: subOrg.id },
      rootOrgId: root.id
    });
  });
});
