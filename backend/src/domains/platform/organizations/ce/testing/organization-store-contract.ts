import { randomUUID } from "node:crypto";

import { Organization } from "../models/organization";
import { TOrganizationStore } from "../services/dependencies";
import { actorOrg } from "./actor-context-fixture";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";

export type TNewOrgInput = { rootOrgId?: string; shouldUseNewPrivilegeSystem?: boolean };

// Users aren't owned by these stores, so each backend creates its own.
export type TOrganizationStoreFixture = {
  organizationStore: TOrganizationStore;
  newOrg: (input?: TNewOrgInput) => Promise<string>;
  newUser: () => Promise<string>;
  setMfaSettings: (
    orgId: string,
    settings: { enforceMfa: boolean; allowedMfaMethods?: string[]; ssoMfaTrust?: string }
  ) => Promise<void>;
  setSessionSettings: (orgId: string, settings: { mcpEnabled: boolean; userTokenExpiration: string }) => Promise<void>;
  // organizations.aiConnectionId references app_connections, so a saved connection id must exist there.
  newAppConnection: (orgId: string) => Promise<string>;
};

export const inMemoryOrganizationStoreFixture = async (): Promise<TOrganizationStoreFixture> => {
  const organizationStore = new InMemoryOrganizationStore();
  return {
    organizationStore,
    newOrg: async ({ rootOrgId, shouldUseNewPrivilegeSystem = true } = {}) => {
      const org = actorOrg({
        shouldUseNewPrivilegeSystem,
        ...(rootOrgId ? { rootOrgId, parentOrgId: rootOrgId } : {})
      });
      organizationStore.add(org);
      return org.id;
    },
    newUser: async () => randomUUID(),
    setMfaSettings: async (orgId, { enforceMfa, allowedMfaMethods, ssoMfaTrust = "none" }) => {
      organizationStore.mfaSettings.set(orgId, {
        enforceMfa,
        allowedMfaMethods: allowedMfaMethods ?? null,
        ssoMfaTrust
      });
    },
    setSessionSettings: async (orgId, settings) => organizationStore.setSessionSettings(orgId, settings),
    newAppConnection: async () => randomUUID()
  };
};

export const describeOrganizationStoreContract = (name: string, setup: () => Promise<TOrganizationStoreFixture>) => {
  describe(`OrganizationStore contract: ${name}`, () => {
    test("should save an org's AI settings and read them back, touching only that org", async () => {
      // Setup
      const { organizationStore, newOrg, newAppConnection } = await setup();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const connectionId = await newAppConnection(orgId);
      const orgBefore = await organizationStore.findView(orgId);

      // Action
      const before = await organizationStore.findAiSettings(orgId);
      const saved = await organizationStore.saveAiSettings(orgId, { connectionId, model: "claude-model" });

      // Assert
      expect(before).toEqual({ connectionId: null, model: null });
      expect(saved).toBe(true);
      expect(await organizationStore.findAiSettings(orgId)).toEqual({ connectionId, model: "claude-model" });
      expect(await organizationStore.findAiSettings(otherOrgId)).toEqual({ connectionId: null, model: null });
      const { updatedAt: _updatedAtAfter, ...orgAfter } = (await organizationStore.findView(orgId))!;
      const { updatedAt: _updatedAtBefore, ...orgBeforeColumns } = orgBefore!;
      expect(orgAfter).toEqual({ ...orgBeforeColumns, aiConnectionId: connectionId, aiModel: "claude-model" });
    });

    test("should clear an org's AI settings", async () => {
      // Setup
      const { organizationStore, newOrg, newAppConnection } = await setup();
      const orgId = await newOrg();
      const connectionId = await newAppConnection(orgId);
      await organizationStore.saveAiSettings(orgId, { connectionId, model: "claude-model" });

      // Action
      const saved = await organizationStore.saveAiSettings(orgId, { connectionId: null, model: null });

      // Assert
      expect(saved).toBe(true);
      expect(await organizationStore.findAiSettings(orgId)).toEqual({ connectionId: null, model: null });
    });

    test("should find no AI settings and save none for an org that does not exist", async () => {
      // Setup
      const { organizationStore } = await setup();
      const missingOrgId = randomUUID();

      // Action
      const saved = await organizationStore.saveAiSettings(missingOrgId, { connectionId: null, model: null });

      // Assert
      expect(saved).toBe(false);
      expect(await organizationStore.findAiSettings(missingOrgId)).toBeNull();
    });

    test("should insert a root org that can be read back and then deleted once", async () => {
      // Setup
      const { organizationStore, newUser } = await setup();
      const creatorUserId = await newUser();

      // Action
      const inserted = await organizationStore.insert(
        Organization.create({ name: "Acme", createdByUserId: creatorUserId })
      );

      // Assert
      expect(inserted.toJSON()).toMatchObject({
        name: "Acme",
        rootOrgId: null,
        createdByUserId: creatorUserId,
        orgWideSecretValueTrackingEnabled: true
      });
      expect((await organizationStore.findRoot(inserted.id))?.toJSON()).toMatchObject({
        id: inserted.id,
        name: "Acme"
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
      const inserted = await organizationStore.insert(
        Organization.createSubOrganization({
          id: randomUUID(),
          name: "Team",
          slug: "team",
          rootOrgId: root,
          parentOrgId: root
        })
      );
      const renamed = await organizationStore.renameSubOrganization(inserted.id, { name: "Squad", slug: "squad" });

      // Assert
      expect(inserted.toJSON()).toMatchObject({
        name: "Team",
        slug: "team",
        rootOrgId: root,
        parentOrgId: root,
        createdByUserId: null,
        orgWideSecretValueTrackingEnabled: true
      });
      expect(renamed?.toJSON()).toMatchObject({ id: inserted.id, name: "Squad", slug: "squad" });
      expect((await organizationStore.find(inserted.id))?.slug).toBe("squad");
      expect(await organizationStore.renameSubOrganization(randomUUID(), { name: "X" })).toBeNull();
      expect(await organizationStore.renameSubOrganization(root, { name: "X" })).toBeNull();
    });

    test("should read a sub-org as any org but not as a root", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });

      // Action
      const asAny = await organizationStore.find(subOrg);
      const asRoot = await organizationStore.findRoot(subOrg);

      // Assert
      expect(asAny?.isSubOrg()).toBe(true);
      expect(asAny?.rootId).toBe(root);
      expect(asRoot).toBeNull();
    });

    test("should read any org, root or sub-org, as a model and as the API's view", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });

      // Action
      const asRoot = await organizationStore.find(root);
      const asSubOrg = await organizationStore.find(subOrg);
      const missing = await organizationStore.find(randomUUID());
      const subOrgView = await organizationStore.findView(subOrg);

      // Assert
      expect(asRoot?.isSubOrg()).toBe(false);
      expect(asRoot?.rootId).toBe(root);
      expect(asSubOrg?.toJSON()).toMatchObject({ id: subOrg, rootOrgId: root });
      expect(missing).toBeNull();
      expect(subOrgView).toMatchObject({ id: subOrg, rootOrgId: root, authEnforced: false });
      expect(await organizationStore.findView(randomUUID())).toBeNull();
    });

    test("should list the name and slug of the given orgs once each, leaving out missing ones", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      const [rootRow, subOrgRow] = [await organizationStore.findById(root), await organizationStore.findById(subOrg)];

      // Action
      const found = await organizationStore.listByIds([subOrg, root, subOrg, randomUUID()]);

      // Assert
      expect([...found].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [rootRow, subOrgRow].sort((a, b) => a!.id.localeCompare(b!.id))
      );
      expect(await organizationStore.listByIds([])).toEqual([]);
    });

    test("should list the given orgs, roots and sub-orgs, once each and none that are missing", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      await newOrg();

      // Action
      const found = await organizationStore.listViewsByIds([root, subOrg, root, randomUUID()]);
      const none = await organizationStore.listViewsByIds([]);

      // Assert
      expect(found.map((org) => [org.id, org.rootOrgId ?? null]).sort()).toEqual(
        [
          [root, null],
          [subOrg, root]
        ].sort()
      );
      expect(none).toEqual([]);
    });

    test("should list the enforcing roots of the given orgs once each, whichever org of the tree is given", async () => {
      // Setup
      const { organizationStore, newOrg, setMfaSettings } = await setup();
      const enforcingRoot = await newOrg();
      const enforcingSub = await newOrg({ rootOrgId: enforcingRoot });
      const otherEnforcingRoot = await newOrg();
      const otherEnforcingSub = await newOrg({ rootOrgId: otherEnforcingRoot });
      const looseRoot = await newOrg();
      const looseSub = await newOrg({ rootOrgId: looseRoot });
      await setMfaSettings(enforcingRoot, { enforceMfa: true, allowedMfaMethods: ["totp"] });
      await setMfaSettings(otherEnforcingRoot, { enforceMfa: true });
      await setMfaSettings(looseSub, { enforceMfa: true });

      // Action
      const enforcing = await organizationStore.listMfaEnforcingRoots([
        enforcingRoot,
        enforcingSub,
        otherEnforcingSub,
        looseSub,
        randomUUID()
      ]);
      const none = await organizationStore.listMfaEnforcingRoots([]);

      // Assert
      expect([...enforcing].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [
          { id: enforcingRoot, enforceMfa: true, allowedMfaMethods: ["totp"], ssoMfaTrust: "none" },
          { id: otherEnforcingRoot, enforceMfa: true, allowedMfaMethods: null, ssoMfaTrust: "none" }
        ].sort((a, b) => a.id.localeCompare(b.id))
      );
      expect(none).toEqual([]);
    });

    test("should find a root org by its slug and never a sub-org", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      const rootSlug = (await organizationStore.findById(root))!.slug;
      const subOrgSlug = (await organizationStore.findById(subOrg))!.slug;

      // Action
      const asRoot = await organizationStore.findRootBySlug(rootSlug);
      const asSubOrg = await organizationStore.findRootBySlug(subOrgSlug);
      const missing = await organizationStore.findRootBySlug(`missing-${randomUUID()}`);

      // Assert
      expect(asRoot?.toJSON()).toMatchObject({ id: root, slug: rootSlug });
      expect(asSubOrg).toBeNull();
      expect(missing).toBeNull();
    });

    test("should upgrade the privilege system only once", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const orgId = await newOrg({ shouldUseNewPrivilegeSystem: false });
      const at = new Date();
      const [byAda, byBob] = [(await organizationStore.find(orgId))!, (await organizationStore.find(orgId))!];
      byAda.upgradePrivilegeSystem({ initiatedByUsername: "ada", at });
      byBob.upgradePrivilegeSystem({ initiatedByUsername: "bob", at });

      // Action
      const first = await organizationStore.savePrivilegeSystemUpgrade(byAda);
      const second = await organizationStore.savePrivilegeSystemUpgrade(byBob);

      // Assert
      expect(first).toBe(true);
      expect(second).toBe(false);
      expect((await organizationStore.find(orgId))?.toJSON()).toMatchObject({
        shouldUseNewPrivilegeSystem: true,
        privilegeUpgradeInitiatedByUsername: "ada"
      });
    });

    test("should list the root orgs a user created, leaving out sub-orgs and other creators' orgs", async () => {
      // Setup
      const { organizationStore, newUser } = await setup();
      const [creatorUserId, otherUserId] = [await newUser(), await newUser()];
      const first = await organizationStore.insert(
        Organization.create({ name: "First", createdByUserId: creatorUserId })
      );
      const second = await organizationStore.insert(
        Organization.create({ name: "Second", createdByUserId: creatorUserId })
      );
      await organizationStore.insert(Organization.create({ name: "Other", createdByUserId: otherUserId }));
      await organizationStore.insert(
        Organization.createSubOrganization({
          id: randomUUID(),
          name: "Team",
          slug: `team-${randomUUID().slice(0, 8)}`,
          rootOrgId: first.id,
          parentOrgId: first.id
        })
      );

      // Action
      const orgIds = await organizationStore.listRootOrgIdsCreatedBy(creatorUserId);

      // Assert
      expect(orgIds.sort()).toEqual([first.id, second.id].sort());
    });

    test("should list the names of root orgs and sub-orgs by id, leaving out missing ones", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const subOrg = await newOrg({ rootOrgId: root });
      await newOrg();

      // Action
      const names = await organizationStore.listNamesByIds([root, subOrg, randomUUID()]);
      const none = await organizationStore.listNamesByIds([]);

      // Assert
      expect(names.sort((a, b) => (a.rootOrgId ?? "").localeCompare(b.rootOrgId ?? ""))).toEqual([
        { id: root, name: (await organizationStore.findById(root))?.name, rootOrgId: null },
        { id: subOrg, name: (await organizationStore.findById(subOrg))?.name, rootOrgId: root }
      ]);
      expect(none).toEqual([]);
    });

    test("should give the tree of each root org asked for, leaving out sub-orgs and missing orgs", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const root = await newOrg();
      const [first, second] = [await newOrg({ rootOrgId: root }), await newOrg({ rootOrgId: root })];
      const lone = await newOrg();
      const otherRoot = await newOrg();
      const otherSubOrg = await newOrg({ rootOrgId: otherRoot });

      // Action
      const trees = await organizationStore.listRootTrees([root, lone, otherSubOrg, randomUUID()]);
      const none = await organizationStore.listRootTrees([]);

      // Assert
      expect(
        trees.map((tree) => ({ ...tree, orgIds: [...tree.orgIds].sort() })).sort((a, b) => a.id.localeCompare(b.id))
      ).toEqual(
        [
          { id: root, name: (await organizationStore.findById(root))?.name, orgIds: [root, first, second].sort() },
          { id: lone, name: (await organizationStore.findById(lone))?.name, orgIds: [lone] }
        ].sort((a, b) => a.id.localeCompare(b.id))
      );
      expect(none).toEqual([]);
    });

    test("should find the org's creation time, and none for a missing org", async () => {
      // Setup
      const { organizationStore, newOrg } = await setup();
      const orgId = await newOrg();

      // Action
      const found = await organizationStore.findCreatedAt(orgId);
      const missing = await organizationStore.findCreatedAt(randomUUID());

      // Assert
      expect(found).toBeInstanceOf(Date);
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
  });
};
