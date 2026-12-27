import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeKmipClientStoreContract, TKmipClientStoreFixture } from "../testing/kmip-client-store-contract";
import { KmipClientStore } from "./kmip-client-store";

describe("KmipClientStore", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TKmipClientStoreFixture> => ({
    kmipClientStore: new KmipClientStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    newProject: async (orgId, options) => {
      const { project } = await h.factories.project({
        orgId,
        environments: [],
        type: ProjectType.KMS,
        ...options
      });
      return project.id;
    }
  });

  describeKmipClientStoreContract("postgres", postgresFixture);
});
