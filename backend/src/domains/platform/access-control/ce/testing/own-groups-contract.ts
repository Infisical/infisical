import { randomUUID } from "node:crypto";

import { OrgMembershipRole } from "@app/db/schemas";

import { Group } from "../models/group";
import { TGroupManagementService, TGroupManagementTransaction } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryGroupManagementService } from "./in-memory-group-management-service";

export type TOwnGroupsFixture = {
  groupManagementService: TGroupManagementService;
  newOrg: () => Promise<string>;
  inTransaction: <T>(work: (groups: TGroupManagementTransaction) => Promise<T>) => Promise<T>;
};

export const inMemoryOwnGroupsFixture = async (): Promise<TOwnGroupsFixture> => {
  const groupManagementService = new InMemoryGroupManagementService(new InMemoryGrantStore());
  return {
    groupManagementService,
    newOrg: async () => randomUUID(),
    inTransaction: (work) => work(groupManagementService.within())
  };
};

const byId = (groups: Group[]) => [...groups].sort((a, b) => (a.id < b.id ? -1 : 1)).map((group) => group.id);

// The reads of the groups an org owns, run on InMemoryGroupManagementService and on GroupManagementService over
// Postgres, so the double other domains test with answers as the store does.
export const describeOwnGroupsContract = (name: string, setup: () => Promise<TOwnGroupsFixture>) => {
  const arrange = async (names: string[]) => {
    const fixture = await setup();
    const orgId = await fixture.newOrg();
    const otherOrgId = await fixture.newOrg();
    const create = (org: string, groupName: string) =>
      fixture.groupManagementService.createGroup({
        orgId: org,
        name: groupName,
        slug: `${groupName.toLowerCase()}-${randomUUID().slice(0, 8)}`,
        role: { slug: OrgMembershipRole.NoAccess, customRoleId: null }
      });
    const groups: Group[] = [];
    for (const groupName of names) {
      // eslint-disable-next-line no-await-in-loop
      groups.push(await create(orgId, groupName));
    }
    const otherOrgGroup = await create(otherOrgId, "Elsewhere");
    return { ...fixture, orgId, groups, otherOrgGroup };
  };

  describe(`Own group reads contract (${name})`, () => {
    test("should list only the org's own groups, ordered by id, with the count", async () => {
      // Setup
      const { groupManagementService, orgId, groups } = await arrange(["Eng", "Ops", "Sales"]);

      // Action
      const page = await groupManagementService.listOwnGroups({ orgId, offset: 0, limit: 10 });

      // Assert
      expect(page.groups.map((group) => group.id)).toEqual(byId(groups));
      expect(page.totalCount).toBe(3);
    });

    test("should match the name exactly, case included", async () => {
      // Setup
      const { groupManagementService, orgId, groups } = await arrange(["Eng", "eng", "Engineering"]);

      // Action
      const page = await groupManagementService.listOwnGroups({ orgId, name: "Eng", offset: 0, limit: 10 });

      // Assert
      expect(page.groups.map((group) => group.id)).toEqual([groups[0].id]);
      expect(page.totalCount).toBe(1);
    });

    test("should filter by id and find nothing for another org's group", async () => {
      // Setup
      const { groupManagementService, orgId, groups, otherOrgGroup } = await arrange(["Eng", "Ops"]);

      // Action
      const own = await groupManagementService.listOwnGroups({ orgId, id: groups[1].id, offset: 0, limit: 10 });
      const other = await groupManagementService.listOwnGroups({ orgId, id: otherOrgGroup.id, offset: 0, limit: 10 });

      // Assert
      expect(own).toEqual({ groups: [expect.objectContaining({ id: groups[1].id, name: "Ops" })], totalCount: 1 });
      expect(other).toEqual({ groups: [], totalCount: 0 });
    });

    test("should page by offset and limit and count every match", async () => {
      // Setup
      const { groupManagementService, orgId, groups } = await arrange(["A", "B", "C", "D"]);
      const ids = byId(groups);

      // Action
      const page = await groupManagementService.listOwnGroups({ orgId, offset: 1, limit: 2 });

      // Assert
      expect(page.groups.map((group) => group.id)).toEqual(ids.slice(1, 3));
      expect(page.totalCount).toBe(4);
    });

    test("should read every group for a limit of 0 and start at the first for an offset below 1", async () => {
      // Setup
      const { groupManagementService, orgId, groups } = await arrange(["A", "B", "C"]);

      // Action
      const page = await groupManagementService.listOwnGroups({ orgId, offset: -1, limit: 0 });

      // Assert
      expect(page.groups.map((group) => group.id)).toEqual(byId(groups));
    });

    test("should find an own group with its timestamps and not another org's", async () => {
      // Setup
      const { groupManagementService, orgId, groups, otherOrgGroup } = await arrange(["Eng"]);

      // Action
      const own = await groupManagementService.findOwnGroup({ orgId, groupId: groups[0].id });
      const other = await groupManagementService.findOwnGroup({ orgId, groupId: otherOrgGroup.id });

      // Assert
      expect(own).toEqual(groups[0]);
      expect(other).toBeNull();
    });

    test("should find own groups by id and by exact name in a transaction", async () => {
      // Setup
      const { inTransaction, orgId, groups } = await arrange(["Eng"]);

      // Action
      const found = await inTransaction(async (tx) => ({
        byId: await tx.findOwnGroup({ orgId, groupId: groups[0].id }),
        byName: await tx.findOwnGroupByName({ orgId, name: "Eng" }),
        byOtherCase: await tx.findOwnGroupByName({ orgId, name: "eng" })
      }));

      // Assert
      expect(found).toEqual({ byId: groups[0], byName: groups[0], byOtherCase: null });
    });

    test("should not find another org's group by name in a transaction", async () => {
      // Setup
      const { inTransaction, orgId, otherOrgGroup } = await arrange(["Eng"]);

      // Action
      const found = await inTransaction((tx) => tx.findOwnGroupByName({ orgId, name: otherOrgGroup.name }));

      // Assert
      expect(found).toBeNull();
    });
  });
};
