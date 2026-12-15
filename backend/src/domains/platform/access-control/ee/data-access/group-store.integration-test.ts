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
});
