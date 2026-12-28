import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { certificateFixture } from "../testing/certificate-fixture";
import { describeCertificateStoreContract } from "../testing/certificate-store-contract";
import { CertificateStore } from "./certificate-store";

describe("CertificateStore", () => {
  const h = setupIntegration();

  describeCertificateStoreContract("CertificateStore contract: postgres", async () => ({
    store: new CertificateStore(poolStoreConnection(h.db, () => h.db)),
    ...certificateFixture(h.db, h.factories)
  }));
});
