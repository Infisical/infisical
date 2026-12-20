import { randomUUID } from "node:crypto";

import { describeCertificateStoreContract } from "../testing/certificate-store-contract";
import { InMemoryCertificateStore } from "../testing/in-memory-certificate-store";

describeCertificateStoreContract("CertificateStore contract: in memory", async () => {
  const store = new InMemoryCertificateStore();
  const orgOfProject = new Map<string, string>();
  return {
    store,
    newProject: async (orgId = randomUUID()) => {
      const projectId = randomUUID();
      orgOfProject.set(projectId, orgId);
      return { orgId, projectId };
    },
    addCertificate: async ({ projectId, serialNumber, commonName, fingerprintSha1, fingerprintSha256 }) =>
      store.addCertificate({
        orgId: orgOfProject.get(projectId)!,
        projectId,
        serialNumber: serialNumber ?? randomUUID(),
        commonName: commonName ?? randomUUID(),
        fingerprintSha1,
        fingerprintSha256
      }),
    addRequest: async (_projectId, certificateId) => store.addRequest(certificateId)
  };
});
