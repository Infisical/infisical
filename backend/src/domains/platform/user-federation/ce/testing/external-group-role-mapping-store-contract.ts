import { randomUUID } from "node:crypto";

import { OrgMembershipRole } from "@app/db/schemas";

import { ExternalGroupRoleMappings, TExternalGroupRoleMapping } from "../models/external-group-role-mappings";
import { TExternalGroupRoleMappingStore } from "../services/dependencies";
import { InMemoryExternalGroupRoleMappingStore } from "./in-memory-external-group-role-mapping-store";

// roleId references roles, so each backend makes the custom role a mapping names.
export type TExternalGroupRoleMappingStoreFixture = {
  externalGroupRoleMappingStore: TExternalGroupRoleMappingStore;
  newOrg: () => Promise<string>;
  newCustomRole: (orgId: string) => Promise<string>;
};

export const inMemoryExternalGroupRoleMappingStoreFixture =
  async (): Promise<TExternalGroupRoleMappingStoreFixture> => ({
    externalGroupRoleMappingStore: new InMemoryExternalGroupRoleMappingStore(),
    newOrg: async () => randomUUID(),
    newCustomRole: async () => randomUUID()
  });

const byGroupName = (mappings: TExternalGroupRoleMapping[]) =>
  [...mappings].sort((a, b) => a.groupName.localeCompare(b.groupName));

export const describeExternalGroupRoleMappingStoreContract = (
  name: string,
  setup: () => Promise<TExternalGroupRoleMappingStoreFixture>
) => {
  describe(`ExternalGroupRoleMappingStore contract: ${name}`, () => {
    test("should read an empty set for an org without mappings", async () => {
      // Setup
      const { externalGroupRoleMappingStore, newOrg } = await setup();
      const orgId = await newOrg();

      // Action
      const mappings = await externalGroupRoleMappingStore.findByOrgId(orgId);

      // Assert
      expect(mappings.orgId).toBe(orgId);
      expect(mappings.mappings).toEqual([]);
    });

    test("should replace by group name: drop, change and add, leaving other orgs alone", async () => {
      // Setup
      const { externalGroupRoleMappingStore, newOrg, newCustomRole } = await setup();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const customRoleId = await newCustomRole(orgId);
      const empty = await externalGroupRoleMappingStore.findByOrgId(orgId);
      await externalGroupRoleMappingStore.replace({
        current: empty,
        next: ExternalGroupRoleMappings.create({
          orgId,
          mappings: [
            { groupName: "engineering", role: OrgMembershipRole.Member, roleId: null },
            { groupName: "contractors", role: OrgMembershipRole.NoAccess, roleId: null }
          ]
        })
      });
      await externalGroupRoleMappingStore.replace({
        current: await externalGroupRoleMappingStore.findByOrgId(otherOrgId),
        next: ExternalGroupRoleMappings.create({
          orgId: otherOrgId,
          mappings: [{ groupName: "engineering", role: OrgMembershipRole.Admin, roleId: null }]
        })
      });
      const current = await externalGroupRoleMappingStore.findByOrgId(orgId);
      const next = ExternalGroupRoleMappings.create({
        orgId,
        mappings: [
          { groupName: "engineering", role: OrgMembershipRole.Custom, roleId: customRoleId },
          { groupName: "admins", role: OrgMembershipRole.Admin, roleId: null }
        ]
      });

      // Action
      const saved = await externalGroupRoleMappingStore.replace({ current, next });

      // Assert
      const expected = byGroupName([
        { groupName: "admins", role: OrgMembershipRole.Admin, roleId: null },
        { groupName: "engineering", role: OrgMembershipRole.Custom, roleId: customRoleId }
      ]);
      expect(byGroupName(saved.mappings)).toEqual(expected);
      expect(byGroupName((await externalGroupRoleMappingStore.findByOrgId(orgId)).mappings)).toEqual(expected);
      expect((await externalGroupRoleMappingStore.findByOrgId(otherOrgId)).mappings).toEqual([
        { groupName: "engineering", role: OrgMembershipRole.Admin, roleId: null }
      ]);
    });

    test("should keep a changed mapping's row, so its id survives a role change", async () => {
      // Setup
      const { externalGroupRoleMappingStore, newOrg } = await setup();
      const orgId = await newOrg();
      await externalGroupRoleMappingStore.replace({
        current: await externalGroupRoleMappingStore.findByOrgId(orgId),
        next: ExternalGroupRoleMappings.create({
          orgId,
          mappings: [{ groupName: "engineering", role: OrgMembershipRole.Member, roleId: null }]
        })
      });
      const current = await externalGroupRoleMappingStore.findByOrgId(orgId);
      const [{ id }] = current.toJSON().mappings;

      // Action
      await externalGroupRoleMappingStore.replace({
        current,
        next: ExternalGroupRoleMappings.create({
          orgId,
          mappings: [{ groupName: "engineering", role: OrgMembershipRole.Admin, roleId: null }]
        })
      });

      // Assert
      const [row] = (await externalGroupRoleMappingStore.findByOrgId(orgId)).toJSON().mappings;
      expect(row).toMatchObject({ id, role: OrgMembershipRole.Admin });
    });

    test("should carry a mapping over when its group is renamed", async () => {
      // Setup
      const { externalGroupRoleMappingStore, newOrg } = await setup();
      const orgId = await newOrg();
      await externalGroupRoleMappingStore.replace({
        current: await externalGroupRoleMappingStore.findByOrgId(orgId),
        next: ExternalGroupRoleMappings.create({
          orgId,
          mappings: [{ groupName: "engineering", role: OrgMembershipRole.Admin, roleId: null }]
        })
      });

      // Action
      await externalGroupRoleMappingStore.renameGroup({ orgId, from: "engineering", to: "platform" });

      // Assert
      const mappings = await externalGroupRoleMappingStore.findByOrgId(orgId);
      expect(mappings.roleFor("platform")).toEqual({
        groupName: "platform",
        role: OrgMembershipRole.Admin,
        roleId: null
      });
      expect(mappings.roleFor("engineering")).toBeNull();
    });
  });
};
