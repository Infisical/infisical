import { describe, expect, test, vi } from "vitest";

import { inheritMetadataFromReplacedCertificate } from "./resource-metadata-fns";

const metadataDAL = (rowsByCertificateId: Record<string, Array<{ key: string; value: string; orgId: string }>>) => ({
  find: vi.fn(async ({ certificateId }: { certificateId: string }) => rowsByCertificateId[certificateId] ?? []),
  insertMany: vi.fn()
});

describe("inheritMetadataFromReplacedCertificate", () => {
  test("gives the new certificate the replaced certificate's tags beside the ones its own request set", async () => {
    const dal = metadataDAL({
      "cert-old": [
        { key: "team", value: "edge", orgId: "org-1" },
        { key: "ComputerSid", value: "S-1-5-21-old", orgId: "org-1" }
      ],
      "cert-new": [{ key: "ComputerSid", value: "S-1-5-21-new", orgId: "org-1" }]
    });

    await inheritMetadataFromReplacedCertificate(dal as never, {
      replacedCertificateId: "cert-old",
      renewedCertificateId: "cert-new"
    });

    expect(dal.insertMany).toHaveBeenCalledWith(
      [{ key: "team", value: "edge", certificateId: "cert-new", orgId: "org-1" }],
      undefined
    );
  });

  test("writes nothing when the new certificate already has every tag of the replaced one", async () => {
    const dal = metadataDAL({
      "cert-old": [{ key: "team", value: "edge", orgId: "org-1" }],
      "cert-new": [{ key: "team", value: "payments", orgId: "org-1" }]
    });

    await inheritMetadataFromReplacedCertificate(dal as never, {
      replacedCertificateId: "cert-old",
      renewedCertificateId: "cert-new"
    });

    expect(dal.insertMany).not.toHaveBeenCalled();
  });
});
