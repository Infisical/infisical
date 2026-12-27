import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import {
  describeKmipServerCertificateStoreContract,
  TKmipServerCertificateStoreFixture
} from "../testing/kmip-server-certificate-store-contract";
import { KmipServerCertificateStore } from "./kmip-server-certificate-store";

describe("KmipServerCertificateStore", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TKmipServerCertificateStoreFixture> => ({
    kmipServerCertificateStore: new KmipServerCertificateStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  });

  describeKmipServerCertificateStoreContract("postgres", postgresFixture);
});
