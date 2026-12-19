import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { certificateFixture } from "../testing/certificate-fixture";
import { describeCertificateRequestStoreContract } from "../testing/certificate-request-store-contract";
import { CertificateRequestStore } from "./certificate-request-store";

describe("CertificateRequestStore", () => {
  const h = setupIntegration();

  describeCertificateRequestStoreContract("CertificateRequestStore contract: postgres", async () => {
    const { newProject, addCertificate } = certificateFixture(h.db, h.factories);
    const { projectId } = await newProject();
    return {
      store: new CertificateRequestStore(poolStoreConnection(h.db, () => h.db)),
      newCertificateId: () => addCertificate({ projectId }),
      addRequest: async (certificateId) => {
        const [row] = await h
          .db(TableName.CertificateRequests)
          .insert({ projectId, status: "issued", certificateId })
          .returning("id");
        return row.id as string;
      }
    };
  });
});
