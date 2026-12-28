import { OrgMembershipRole } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";

import { describeOwnGroupsContract, TOwnGroupsFixture } from "../../ce/testing/own-groups-contract";
import { AccessControlEeModule } from "../module";

describe("Group store on Postgres", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TOwnGroupsFixture> => {
    const { groupManagementService } = new AccessControlEeModule({ db: h.db });
    return {
      groupManagementService,
      newOrg: async () => (await h.factories.organization()).id,
      inTransaction: (work) => h.db.transaction((trx) => work(groupManagementService.within(sealKnexTransaction(trx))))
    };
  };

  describeOwnGroupsContract("postgres", postgresFixture);

  test("should count the groups of the root org and its sub-orgs for a create's cap", async () => {
    // Setup
    const { groupManagementService } = new AccessControlEeModule({ db: h.db });
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const otherRoot = await h.factories.organization();
    const role = { slug: OrgMembershipRole.NoAccess, customRoleId: null };
    await groupManagementService.createGroup({ orgId: root.id, name: "root-group", role });
    await groupManagementService.createGroup({ orgId: subOrg.id, name: "sub-group", role });
    await groupManagementService.createGroup({ orgId: otherRoot.id, name: "other-group", role });
    const seen: number[] = [];

    // Action
    await groupManagementService.createGroup({
      orgId: subOrg.id,
      name: "another",
      role,
      countCap: { rootOrgId: root.id, assertWithin: (used) => seen.push(used) }
    });

    // Assert
    expect(seen).toEqual([2]);
  });
});
