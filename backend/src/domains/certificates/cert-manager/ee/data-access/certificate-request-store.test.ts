import { randomUUID } from "node:crypto";

import { describeCertificateRequestStoreContract } from "../testing/certificate-request-store-contract";
import { InMemoryCertificateRequestStore } from "../testing/in-memory-certificate-request-store";

describeCertificateRequestStoreContract("CertificateRequestStore contract: in memory", async () => {
  const store = new InMemoryCertificateRequestStore();
  return {
    store,
    newCertificateId: async () => randomUUID(),
    addRequest: async (certificateId) => store.addRequest(certificateId)
  };
});
