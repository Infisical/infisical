import { randomUUID } from "node:crypto";

import { LdapGroupMap } from "../models/ldap-group-map";
import { TLdapGroupMapStore } from "../services/dependencies";
import { InMemoryLdapGroupMapStore } from "./in-memory-ldap-group-map-store";

type TGroup = { id: string; name: string; slug: string };

// Maps reference an LDAP config and a group of its org, which each backend creates its own way.
export type TLdapGroupMapStoreFixture = {
  ldapGroupMapStore: TLdapGroupMapStore;
  newConfig: () => Promise<{ orgId: string; ldapConfigId: string }>;
  newGroup: (orgId: string, slug: string) => Promise<TGroup>;
};

export const inMemoryLdapGroupMapStoreFixture = async (): Promise<TLdapGroupMapStoreFixture> => {
  const ldapGroupMapStore = new InMemoryLdapGroupMapStore();
  return {
    ldapGroupMapStore,
    newConfig: async () => ({ orgId: randomUUID(), ldapConfigId: randomUUID() }),
    newGroup: async (_orgId, slug) => {
      const group = { id: randomUUID(), name: slug, slug };
      ldapGroupMapStore.addGroup(group);
      return group;
    }
  };
};

export const describeLdapGroupMapStoreContract = (name: string, setup: () => Promise<TLdapGroupMapStoreFixture>) => {
  describe(`LdapGroupMapStore contract: ${name}`, () => {
    test("should list a config's maps, alone and with their groups, and none of another config's", async () => {
      // Setup
      const { ldapGroupMapStore, newConfig, newGroup } = await setup();
      const { orgId, ldapConfigId } = await newConfig();
      const other = await newConfig();
      const engineering = await newGroup(orgId, "engineering");
      const otherGroup = await newGroup(other.orgId, "other");
      const map = await ldapGroupMapStore.insert(
        LdapGroupMap.create({ ldapConfigId, ldapGroupCN: "Engineers", groupId: engineering.id })
      );
      await ldapGroupMapStore.insert(
        LdapGroupMap.create({ ldapConfigId: other.ldapConfigId, ldapGroupCN: "Engineers", groupId: otherGroup.id })
      );

      // Action
      const maps = await ldapGroupMapStore.listByConfigId(ldapConfigId);
      const withGroups = await ldapGroupMapStore.listWithGroupsByConfigId(ldapConfigId);

      // Assert
      expect(maps.map((entry) => entry.toJSON())).toEqual([map?.toJSON()]);
      expect(withGroups).toEqual([{ id: map?.id, ldapConfigId, ldapGroupCN: "Engineers", group: engineering }]);
    });

    test("should insert nothing when the CN is already mapped to that group", async () => {
      // Setup
      const { ldapGroupMapStore, newConfig, newGroup } = await setup();
      const { orgId, ldapConfigId } = await newConfig();
      const group = await newGroup(orgId, "engineering");
      await ldapGroupMapStore.insert(
        LdapGroupMap.create({ ldapConfigId, ldapGroupCN: "Engineers", groupId: group.id })
      );

      // Action
      const duplicate = await ldapGroupMapStore.insert(
        LdapGroupMap.create({ ldapConfigId, ldapGroupCN: "Engineers", groupId: group.id })
      );

      // Assert
      expect(duplicate).toBeNull();
      expect(await ldapGroupMapStore.listByConfigId(ldapConfigId)).toHaveLength(1);
    });

    test("should delete a map only through its own config", async () => {
      // Setup
      const { ldapGroupMapStore, newConfig, newGroup } = await setup();
      const { orgId, ldapConfigId } = await newConfig();
      const other = await newConfig();
      const group = await newGroup(orgId, "engineering");
      const map = (await ldapGroupMapStore.insert(
        LdapGroupMap.create({ ldapConfigId, ldapGroupCN: "Engineers", groupId: group.id })
      ))!;

      // Action
      const throughOther = await ldapGroupMapStore.delete({ ldapConfigId: other.ldapConfigId, id: map.id });
      const deleted = await ldapGroupMapStore.delete({ ldapConfigId, id: map.id });

      // Assert
      expect(throughOther).toBeNull();
      expect(deleted?.toJSON()).toEqual(map.toJSON());
      expect(await ldapGroupMapStore.listByConfigId(ldapConfigId)).toEqual([]);
    });
  });
};
