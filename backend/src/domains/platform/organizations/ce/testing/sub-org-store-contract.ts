import { randomUUID } from "node:crypto";

import { Organization } from "../models/organization";
import { TOrganizationStore, TSubOrgStore } from "../services/dependencies";
import { actorOrg } from "./actor-context-fixture";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";
import { InMemorySubOrgStore } from "./in-memory-sub-org-store";

// Sub-org rows are written by OrganizationStore, so each backend gives both over the same data.
export type TSubOrgStoreFixture = {
  subOrgStore: TSubOrgStore;
  organizationStore: TOrganizationStore;
  newRootOrg: () => Promise<string>;
};

export const inMemorySubOrgStoreFixture = async (): Promise<TSubOrgStoreFixture> => {
  const organizationStore = new InMemoryOrganizationStore();
  return {
    subOrgStore: new InMemorySubOrgStore(organizationStore),
    organizationStore,
    newRootOrg: async () => {
      const org = actorOrg();
      organizationStore.add(org);
      return org.id;
    }
  };
};

export const describeSubOrgStoreContract = (name: string, setup: () => Promise<TSubOrgStoreFixture>) => {
  describe(`SubOrgStore contract: ${name}`, () => {
    const arrange = async () => {
      const fixture = await setup();
      const rootOrgId = await fixture.newRootOrg();
      const subOrg = (subOrgName: string, root = rootOrgId) =>
        fixture.organizationStore.insert(
          Organization.createSubOrganization({
            id: randomUUID(),
            name: subOrgName,
            slug: `${subOrgName.toLowerCase()}-${randomUUID().slice(0, 8)}`,
            rootOrgId: root,
            parentOrgId: root
          })
        );
      return { ...fixture, rootOrgId, subOrg };
    };

    test("should count the sub-orgs of the root only", async () => {
      // Setup
      const { subOrgStore, newRootOrg, rootOrgId, subOrg } = await arrange();
      await subOrg("Alpha");
      await subOrg("Beta");
      await subOrg("Echo", await newRootOrg());

      // Action
      const count = await subOrgStore.countInRoot(rootOrgId);

      // Assert
      expect(count).toBe(2);
    });

    test("should list only the given sub-orgs of the root, counting before it pages", async () => {
      // Setup
      const { subOrgStore, newRootOrg, rootOrgId, subOrg } = await arrange();
      const [alpha, , gamma, delta] = [
        await subOrg("Alpha"),
        await subOrg("Beta"),
        await subOrg("Gamma"),
        await subOrg("Delta")
      ];
      const elsewhere = await subOrg("Echo", await newRootOrg());

      // Action
      const firstPage = await subOrgStore.list({
        rootOrgId,
        orgIds: [alpha.id, gamma.id, delta.id, elsewhere.id, rootOrgId],
        limit: 2
      });
      const secondPage = await subOrgStore.list({
        rootOrgId,
        orgIds: [alpha.id, gamma.id, delta.id, elsewhere.id, rootOrgId],
        limit: 2,
        offset: 2
      });

      // Assert
      expect(firstPage).toMatchObject({ totalCount: 3, subOrgs: [{ id: alpha.id }, { id: delta.id }] });
      expect(secondPage).toMatchObject({ totalCount: 3, subOrgs: [{ id: gamma.id }] });
    });

    test("should list nothing for an empty id set, and every sub-org of the root without one", async () => {
      // Setup
      const { subOrgStore, rootOrgId, subOrg } = await arrange();
      await subOrg("Alpha");
      await subOrg("Beta");

      // Action
      const none = await subOrgStore.list({ rootOrgId, orgIds: [] });
      const all = await subOrgStore.list({ rootOrgId });

      // Assert
      expect(none).toEqual({ subOrgs: [], totalCount: 0 });
      expect(all.totalCount).toBe(2);
      expect(all.subOrgs.map((org) => org.name)).toEqual(["Alpha", "Beta"]);
    });

    test("should match the search case-insensitively within the given ids", async () => {
      // Setup
      const { subOrgStore, rootOrgId, subOrg } = await arrange();
      const [platform, , payments] = [await subOrg("Platform"), await subOrg("Plasma"), await subOrg("Payments")];

      // Action
      const found = await subOrgStore.list({ rootOrgId, orgIds: [platform.id, payments.id], search: "pla" });

      // Assert
      expect(found).toMatchObject({ totalCount: 1, subOrgs: [{ id: platform.id }] });
    });

    test("should find a sub-org by slug at any depth under its root and nowhere else", async () => {
      // Setup
      const { subOrgStore, organizationStore, newRootOrg, rootOrgId, subOrg } = await arrange();
      const team = await subOrg("Team");
      const nested = await organizationStore.insert(
        Organization.createSubOrganization({
          id: randomUUID(),
          name: "Nested",
          slug: `nested-${randomUUID().slice(0, 8)}`,
          rootOrgId,
          parentOrgId: team.id
        })
      );
      const otherRoot = await newRootOrg();

      // Action
      const found = await Promise.all([
        subOrgStore.findInRootBySlug({ rootOrgId, slug: team.slug }),
        subOrgStore.findInRootBySlug({ rootOrgId, slug: nested.slug }),
        subOrgStore.findInRootBySlug({ rootOrgId: otherRoot, slug: team.slug }),
        subOrgStore.findInRootBySlug({ rootOrgId, slug: "missing" })
      ]);

      // Assert
      expect(found.map((org) => org?.id ?? null)).toEqual([team.id, nested.id, null, null]);
      expect(found[1]).toMatchObject({ rootOrgId, parentOrgId: team.id });
    });
  });
};
