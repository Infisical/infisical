import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import {
  describeKmipClientCertificateStoreContract,
  TKmipClientCertificateStoreFixture
} from "../testing/kmip-client-certificate-store-contract";
import { KmipClientCertificateStore } from "./kmip-client-certificate-store";
import { KmipClientStore } from "./kmip-client-store";

describe("KmipClientCertificateStore", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TKmipClientCertificateStoreFixture> => {
    const connection = poolStoreConnection(h.db, () => h.db);
    return {
      kmipClientStore: new KmipClientStore(connection),
      kmipClientCertificateStore: new KmipClientCertificateStore(connection),
      newProject: async () => {
        const org = await h.factories.organization();
        const { project } = await h.factories.project({ orgId: org.id, environments: [], type: ProjectType.KMS });
        return project.id;
      }
    };
  };

  describeKmipClientCertificateStoreContract("postgres", postgresFixture);
});
