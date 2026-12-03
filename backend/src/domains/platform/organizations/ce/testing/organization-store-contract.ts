import { randomUUID } from "node:crypto";

import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";

import { IncidentContact } from "../models/incident-contact";
import { Organization } from "../models/organization";
import { TIncidentContactStore, TOrganizationStore } from "../services/dependencies";
import { actorOrg } from "./actor-context-fixture";
import { InMemoryIncidentContactStore } from "./in-memory-incident-contact-store";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";

export type TNewOrgInput = { rootOrgId?: string; shouldUseNewPrivilegeSystem?: boolean };

export type TUserMembershipInput = {
  orgId: string;
  userId: string;
  role?: string;
  status?: OrgMembershipStatus;
  isActive?: boolean;
};

// Users, memberships and projects aren't owned by these stores, so each backend creates its own.
export type TOrganizationStoreFixture = {
  organizationStore: TOrganizationStore;
  incidentContactStore: TIncidentContactStore;
  newOrg: (input?: TNewOrgInput) => Promise<string>;
  newUser: () => Promise<string>;
  addUserMembership: (input: TUserMembershipInput) => Promise<void>;
  addPamProject: (orgId: string) => Promise<string>;
  setMfaSettings: (
    orgId: string,
    settings: { enforceMfa: boolean; allowedMfaMethods?: string[]; ssoMfaTrust?: string }
  ) => Promise<void>;
  setSessionSettings: (orgId: string, settings: { mcpEnabled: boolean; userTokenExpiration: string }) => Promise<void>;
};

export const inMemoryOrganizationStoreFixture = async (): Promise<TOrganizationStoreFixture> => {
  const organizationStore = new InMemoryOrganizationStore();
  return {
    organizationStore,
    incidentContactStore: new InMemoryIncidentContactStore(),
    newOrg: async ({ rootOrgId, shouldUseNewPrivilegeSystem = true } = {}) => {
      const org = actorOrg({
        shouldUseNewPrivilegeSystem,
        ...(rootOrgId ? { rootOrgId, parentOrgId: rootOrgId } : {})
      });
      organizationStore.add(org);
      return org.id;
    },
    newUser: async () => randomUUID(),
    addUserMembership: async ({
      orgId,
      userId,
      role = OrgMembershipRole.Member,
      status = OrgMembershipStatus.Accepted,
      isActive = true
    }) => organizationStore.addUserMembership({ orgId, userId, role, status, isActive, joinedAt: new Date() }),
    addPamProject: async (orgId) => {
      const projectId = randomUUID();
      organizationStore.pamProjects.set(orgId, projectId);
      return projectId;
    },
    setMfaSettings: async (orgId, { enforceMfa, allowedMfaMethods, ssoMfaTrust = "none" }) => {
      organizationStore.mfaSettings.set(orgId, {
        enforceMfa,
        allowedMfaMethods: allowedMfaMethods ?? null,
        ssoMfaTrust
      });
    },
    setSessionSettings: async (orgId, settings) => organizationStore.setSessionSettings(orgId, settings)
  };
};

export const describeOrganizationStoreContract = (name: string, setup: () => Promise<TOrganizationStoreFixture>) => {
  describe(`OrganizationStore contract: ${name}`, () => {
    test("should insert a root org that can be read back and then deleted once", async () => {
      // Setup
      const { organizationStore, newUser } = await setup();
      const creatorUserId = await newUser();

      // Action
      const inserted = await organizationStore.insert(
        Organization.create({ name: "Acme", createdByUserId: creatorUserId })
      );

      // Assert
      expect(inserted).toMatchObject({
        name: "Acme",
        createdByUserId: creatorUserId,
        orgWideSecretValueTrackingEnabled: true
      });
      expect(await organizationStore.findRootWithAuthMethod(inserted.id)).toMatchObject({
        id: inserted.id,
        orgAuthMethod: ""
      });
      expect((await organizationStore.deleteById(inserted.id))?.id).toBe(inserted.id);
      expect(await organizationStore.deleteById(inserted.id)).toBeNull();
      expect(await organizationStore.findById(inserted.id)).toBeNull();
    });

    test("should find an org by its slug", async () => {
      // Setup
      const { organizationStore } = await setup();
      const inserted = await organizationStore.insert(Organization.create({ name: "Slugged" }));

      // Action
      const found = await organizationStore.findBySlug(inserted.slug);

      // Assert
      expect(found).toEqual({ id: inserted.id, name: "Slugged", slug: inserted.slug });
      expect(await organizationStore.findBySlug(`${inserted.slug}-missing`)).toBeNull();
    });

    test("should insert a sub-org under its root with value tracking on, and rename it", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();

      // Action
      const inserted = await organizationStore.insertSubOrganization({
        name: "Team",
        slug: "team",
        rootOrgId: root,
        parentOrgId: root
      });
      const renamed = await organizationStore.renameSubOrganization(inserted.id, { name: "Squad", slug: "squad" });

      // Assert
      expect(inserted).toMatchObject({ name: "Team", slug: "team", rootOrgId: root, parentOrgId: root });
      expect(inserted.createdByUserId ?? null).toBeNull();
      expect(inserted.orgWideSecretValueTrackingEnabled).toBe(true);
      expect(renamed).toMatchObject({ id: inserted.id, name: "Squad", slug: "squad" });
      expect((await organizationStore.findSubOrg(root, inserted.id))?.slug).toBe("squad");
      expect(await organizationStore.renameSubOrganization(randomUUID(), { name: "X" })).toBeNull();
      expect(await organizationStore.renameSubOrganization(root, { name: "X" })).toBeNull();
    });

    test("should read a sub-org only under its own root, and not as a root", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const otherRoot = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });

      // Action
      const underRoot = await organizationStore.findSubOrg(root, subOrg);
      const underOther = await organizationStore.findSubOrg(otherRoot, subOrg);
      const asRoot = await organizationStore.findRootWithAuthMethod(subOrg);

      // Assert
      expect(underRoot?.id).toBe(subOrg);
      expect(underOther).toBeNull();
      expect(asRoot).toBeNull();
    });

    test("should read any org, root or sub-org, with no SSO method when none is active", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });

      // Action
      const asRoot = await organizationStore.findWithAuthMethod(root);
      const asSubOrg = await organizationStore.findWithAuthMethod(subOrg);
      const missing = await organizationStore.findWithAuthMethod(randomUUID());

      // Assert
      expect(asRoot).toMatchObject({ id: root, orgAuthMethod: "" });
      expect(asSubOrg).toMatchObject({ id: subOrg, rootOrgId: root, orgAuthMethod: "" });
      expect(missing).toBeNull();
    });

    test("should find a root org by its slug and never a sub-org", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      const rootSlug = (await organizationStore.findById(root))!.slug;
      const subOrgSlug = (await organizationStore.findById(subOrg))!.slug;

      // Action
      const asRoot = await organizationStore.findRootBySlugWithAuthMethod(rootSlug);
      const asSubOrg = await organizationStore.findRootBySlugWithAuthMethod(subOrgSlug);
      const missing = await organizationStore.findRootBySlugWithAuthMethod(`missing-${randomUUID()}`);

      // Assert
      expect(asRoot).toMatchObject({ id: root, slug: rootSlug, orgAuthMethod: "" });
      expect(asSubOrg).toBeNull();
      expect(missing).toBeNull();
    });

    test("should upgrade the privilege system only once", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const orgId = await newOrg({ shouldUseNewPrivilegeSystem: false });
      const at = new Date();

      // Action
      const first = await organizationStore.markPrivilegeSystemUpgraded(orgId, { initiatedByUsername: "ada", at });
      const second = await organizationStore.markPrivilegeSystemUpgraded(orgId, { initiatedByUsername: "bob", at });

      // Assert
      expect(first).toMatchObject({ shouldUseNewPrivilegeSystem: true, privilegeUpgradeInitiatedByUsername: "ada" });
      expect(second).toBeNull();
    });

    test("should count only created root orgs the creator still actively belongs to", async () => {
      // Setup
      const { organizationStore, newUser, addUserMembership } = await setup();
      const creatorUserId = await newUser();
      const kept = await organizationStore.insert(
        Organization.create({ name: "Kept", createdByUserId: creatorUserId })
      );
      const left = await organizationStore.insert(
        Organization.create({ name: "Left", createdByUserId: creatorUserId })
      );
      const invited = await organizationStore.insert(
        Organization.create({ name: "Invited", createdByUserId: creatorUserId })
      );
      await addUserMembership({ orgId: kept.id, userId: creatorUserId });
      await addUserMembership({ orgId: left.id, userId: creatorUserId, isActive: false });
      await addUserMembership({ orgId: invited.id, userId: creatorUserId, status: OrgMembershipStatus.Invited });

      // Action
      const count = await organizationStore.countJoinedRootOrgsCreatedBy(creatorUserId);

      // Assert
      expect(count).toBe(1);
    });

    test("should list a user's root orgs with role and status, invitations included, sub-orgs left out", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const root = await newOrg();
      const invitedTo = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      await addUserMembership({ orgId: root, userId, role: OrgMembershipRole.Admin });
      await addUserMembership({ orgId: invitedTo, userId, status: OrgMembershipStatus.Invited });
      await addUserMembership({ orgId: subOrg, userId });

      // Action
      const organizations = await organizationStore.listUserOrganizations(userId);

      // Assert
      expect(
        organizations
          .map((org) => [org.id, org.userRole, org.userStatus])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      ).toEqual(
        [
          [root, OrgMembershipRole.Admin, OrgMembershipStatus.Accepted],
          [invitedTo, OrgMembershipRole.Member, OrgMembershipStatus.Invited]
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      );
    });

    test("should list each root org with the sub-orgs the user belongs to directly", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const root = await newOrg();
      const joined = await newOrg({ rootOrgId: root });
      await newOrg({ rootOrgId: root });
      await addUserMembership({ orgId: root, userId });
      await addUserMembership({ orgId: joined, userId });

      // Action
      const organizations = await organizationStore.listUserOrganizationsWithSubOrgs(userId);

      // Assert
      expect(organizations.map((org) => [org.id, org.subOrganizations.map((subOrg) => subOrg.id)])).toEqual([
        [root, [joined]]
      ]);
    });

    test("should list a root org whose only member is the user, with its name", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const orgId = await newOrg();
      await addUserMembership({ orgId, userId, role: OrgMembershipRole.Admin });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastMember(userId);

      // Assert
      expect(orgs).toEqual([{ id: orgId, name: (await organizationStore.findById(orgId))?.name }]);
    });

    test("should keep an org another member can sign in to, and ignore invited and deactivated members", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const shared = await newOrg();
      const soleWithInactive = await newOrg();
      await addUserMembership({ orgId: shared, userId });
      await addUserMembership({ orgId: shared, userId: await newUser() });
      await addUserMembership({ orgId: soleWithInactive, userId });
      await addUserMembership({
        orgId: soleWithInactive,
        userId: await newUser(),
        role: OrgMembershipRole.Admin,
        status: OrgMembershipStatus.Invited
      });
      await addUserMembership({ orgId: soleWithInactive, userId: await newUser(), isActive: false });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastMember(userId);

      // Assert
      expect(orgs.map((org) => org.id)).toEqual([soleWithInactive]);
    });

    test("should keep a root org someone else reaches through a sub-org, and never list a sub-org", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      const otherRoot = await newOrg();
      const otherSubOrg = await newOrg({ rootOrgId: otherRoot });
      await addUserMembership({ orgId: root, userId });
      await addUserMembership({ orgId: subOrg, userId: await newUser() });
      await addUserMembership({ orgId: otherSubOrg, userId });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastMember(userId);

      // Assert
      expect(orgs).toEqual([]);
    });

    test("should not list an org the user was deactivated in or is only invited to", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      await addUserMembership({ orgId: await newOrg(), userId, isActive: false });
      await addUserMembership({ orgId: await newOrg(), userId, status: OrgMembershipStatus.Invited });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastMember(userId);

      // Assert
      expect(orgs).toEqual([]);
    });

    test("should list the orgs and sub-orgs whose other members are not admins", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      await addUserMembership({ orgId: root, userId, role: OrgMembershipRole.Admin });
      await addUserMembership({ orgId: root, userId: await newUser() });
      await addUserMembership({ orgId: subOrg, userId, role: OrgMembershipRole.Admin });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastAdmin(userId);

      // Assert
      expect(orgs.sort((a, b) => (a.rootOrgId ?? "").localeCompare(b.rootOrgId ?? ""))).toEqual([
        { id: root, name: (await organizationStore.findById(root))?.name, rootOrgId: null },
        { id: subOrg, name: (await organizationStore.findById(subOrg))?.name, rootOrgId: root }
      ]);
    });

    test("should not list an org with another active admin, and not count a deactivated one", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      const withAdmin = await newOrg();
      const withDeactivatedAdmin = await newOrg();
      await addUserMembership({ orgId: withAdmin, userId, role: OrgMembershipRole.Admin });
      await addUserMembership({ orgId: withAdmin, userId: await newUser(), role: OrgMembershipRole.Admin });
      await addUserMembership({ orgId: withDeactivatedAdmin, userId, role: OrgMembershipRole.Admin });
      await addUserMembership({
        orgId: withDeactivatedAdmin,
        userId: await newUser(),
        role: OrgMembershipRole.Admin,
        isActive: false
      });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastAdmin(userId);

      // Assert
      expect(orgs.map((org) => org.id)).toEqual([withDeactivatedAdmin]);
    });

    test("should not list an org where the user is not an active, accepted admin", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const userId = await newUser();
      await addUserMembership({ orgId: await newOrg(), userId });
      await addUserMembership({ orgId: await newOrg(), userId, role: OrgMembershipRole.Admin, isActive: false });
      await addUserMembership({
        orgId: await newOrg(),
        userId,
        role: OrgMembershipRole.Admin,
        status: OrgMembershipStatus.Invited
      });

      // Action
      const orgs = await organizationStore.listOrgsWhereUserIsLastAdmin(userId);

      // Assert
      expect(orgs).toEqual([]);
    });

    test("should list an org's admins, including deactivated ones, but not invited admins or other roles", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const orgId = await newOrg();
      const admin = await newUser();
      const deactivatedAdmin = await newUser();
      await addUserMembership({ orgId, userId: admin, role: OrgMembershipRole.Admin });
      await addUserMembership({ orgId, userId: deactivatedAdmin, role: OrgMembershipRole.Admin, isActive: false });
      await addUserMembership({
        orgId,
        userId: await newUser(),
        role: OrgMembershipRole.Admin,
        status: OrgMembershipStatus.Invited
      });
      await addUserMembership({ orgId, userId: await newUser() });
      await addUserMembership({ orgId: await newOrg(), userId: await newUser(), role: OrgMembershipRole.Admin });

      // Action
      const userIds = await organizationStore.listNotifiableAdminUserIds(orgId);

      // Assert
      expect(userIds.sort()).toEqual([admin, deactivatedAdmin].sort());
    });

    test("should count only accepted, active members with the org's creation time", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership } = await setup();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      await addUserMembership({ orgId, userId: await newUser() });
      await addUserMembership({ orgId, userId: await newUser() });
      await addUserMembership({ orgId, userId: await newUser(), status: OrgMembershipStatus.Invited });
      await addUserMembership({ orgId, userId: await newUser(), isActive: false });
      await addUserMembership({ orgId: otherOrgId, userId: await newUser() });

      // Action
      const found = await organizationStore.findAgeAndMemberCount(orgId);
      const missing = await organizationStore.findAgeAndMemberCount(randomUUID());

      // Assert
      expect(found?.memberCount).toBe(2);
      expect(found?.createdAt).toBeInstanceOf(Date);
      expect(missing).toBeNull();
    });

    test("should find no session lifetime for an org without one or a missing org", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const orgId = await newOrg();

      // Action
      const unset = await organizationStore.findUserTokenExpiration(orgId);
      const missing = await organizationStore.findUserTokenExpiration(randomUUID());

      // Assert
      expect(unset).toBeNull();
      expect(missing).toBeNull();
    });

    test("should find an org's default membership role, member until one is set, and none for a missing org", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const orgId = await newOrg();

      // Action
      const role = await organizationStore.findDefaultMembershipRole(orgId);
      const missing = await organizationStore.findDefaultMembershipRole(randomUUID());

      // Assert
      expect(role).toBe("member");
      expect(missing).toBeNull();
    });

    test("should find the MFA settings of an org's root from any org of the tree", async () => {
      // Setup
      const { organizationStore, newOrg, setMfaSettings } = await setup();
      const rootId = await newOrg();
      const subId = await newOrg({ rootOrgId: rootId });
      await setMfaSettings(rootId, { enforceMfa: true, allowedMfaMethods: ["totp"], ssoMfaTrust: "signal" });

      // Action
      const fromRoot = await organizationStore.findRootMfaSettings(rootId);
      const fromSub = await organizationStore.findRootMfaSettings(subId);
      const missing = await organizationStore.findRootMfaSettings(randomUUID());

      // Assert
      const expected = { id: rootId, enforceMfa: true, allowedMfaMethods: ["totp"], ssoMfaTrust: "signal" };
      expect(fromRoot).toEqual(expected);
      expect(fromSub).toEqual(expected);
      expect(missing).toBeNull();
    });

    test("should find an org's own settings, and none for a missing org", async () => {
      // Setup
      const { organizationStore, newOrg, setMfaSettings, setSessionSettings } = await setup();
      const rootId = await newOrg();
      const subId = await newOrg({ rootOrgId: rootId });
      await setMfaSettings(rootId, { enforceMfa: true, allowedMfaMethods: ["totp"], ssoMfaTrust: "signal" });
      await setSessionSettings(rootId, { mcpEnabled: false, userTokenExpiration: "7d" });

      // Action
      const root = await organizationStore.findSettings(rootId);
      const sub = await organizationStore.findSettings(subId);
      const missing = await organizationStore.findSettings(randomUUID());

      // Assert
      expect([typeof root?.name, typeof sub?.name]).toEqual(["string", "string"]);
      expect(root).toEqual({
        id: rootId,
        name: root?.name,
        rootOrgId: null,
        mcpEnabled: false,
        userTokenExpiration: "7d",
        enforceMfa: true,
        allowedMfaMethods: ["totp"],
        ssoMfaTrust: "signal",
        requireGatewayPools: false
      });
      expect(sub).toEqual({
        id: subId,
        name: sub?.name,
        rootOrgId: rootId,
        mcpEnabled: true,
        userTokenExpiration: null,
        enforceMfa: false,
        allowedMfaMethods: null,
        ssoMfaTrust: "none",
        requireGatewayPools: false
      });
      expect(missing).toBeNull();
    });

    test("should list the enforcing root orgs the user actively belongs to, once each", async () => {
      // Setup
      const { organizationStore, newOrg, newUser, addUserMembership, setMfaSettings } = await setup();
      const userId = await newUser();
      const enforcingRoot = await newOrg();
      const enforcingSub = await newOrg({ rootOrgId: enforcingRoot });
      const looseRoot = await newOrg();
      const inactiveRoot = await newOrg();
      const invitedRoot = await newOrg();
      await Promise.all(
        [enforcingRoot, inactiveRoot, invitedRoot].map((orgId) => setMfaSettings(orgId, { enforceMfa: true }))
      );
      await addUserMembership({ orgId: enforcingRoot, userId });
      await addUserMembership({ orgId: enforcingSub, userId });
      await addUserMembership({ orgId: looseRoot, userId });
      await addUserMembership({ orgId: inactiveRoot, userId, isActive: false });
      await addUserMembership({ orgId: invitedRoot, userId, status: OrgMembershipStatus.Invited });

      // Action
      const enforcing = await organizationStore.listMfaEnforcingRootOrgsForUser(userId);
      const stranger = await organizationStore.listMfaEnforcingRootOrgsForUser(randomUUID());

      // Assert
      expect(enforcing.map((org) => org.id)).toEqual([enforcingRoot]);
      expect(stranger).toEqual([]);
    });

    test("should find the org's PAM project", async () => {
      // Setup
      const { organizationStore, newOrg, addPamProject } = await setup();
      const orgId = await newOrg();
      const emptyOrgId = await newOrg();
      const projectId = await addPamProject(orgId);

      // Action
      const found = await organizationStore.findLatestPamProjectId(orgId);
      const none = await organizationStore.findLatestPamProjectId(emptyOrgId);

      // Assert
      expect(found).toBe(projectId);
      expect(none).toBeNull();
    });
  });

  describe(`IncidentContactStore contract: ${name}`, () => {
    test("should keep each org's contacts to itself", async () => {
      // Setup
      const { incidentContactStore, newOrg } = await setup();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const contact = await incidentContactStore.insert(IncidentContact.create({ orgId, email: "sec@acme.com" }));
      await incidentContactStore.insert(IncidentContact.create({ orgId: otherOrgId, email: "sec@acme.com" }));

      // Action
      const listed = await incidentContactStore.listByOrg(orgId);
      const found = await incidentContactStore.findByEmail(orgId, "sec@acme.com");
      const deletedElsewhere = await incidentContactStore.deleteById(otherOrgId, contact.id);
      const deleted = await incidentContactStore.deleteById(orgId, contact.id);

      // Assert
      expect(listed.map((row) => row.id)).toEqual([contact.id]);
      expect(found?.id).toBe(contact.id);
      expect(deletedElsewhere).toBeNull();
      expect(deleted?.email).toBe("sec@acme.com");
      expect(await incidentContactStore.listByOrg(orgId)).toEqual([]);
      expect(await incidentContactStore.listByOrg(otherOrgId)).toHaveLength(1);
    });
  });
};
