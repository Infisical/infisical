import { seedData1 } from "@app/db/seed-data";

import { createAlert, getAlert } from "../../testUtils/alerts";
import { createActiveCertManagerProject, createInternalRootCa, deleteInternalCa } from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { overrideLicenseFeatures } from "../../testUtils/license";

const createCaAlert = (dto: { authToken: string; name: string; caIds: string[] }) =>
  createAlert({
    authToken: dto.authToken,
    body: {
      name: dto.name,
      resourceType: "cert-manager.certificate-authority",
      eventType: "cert-manager.certificate-authority.certificate.expiry",
      condition: { alertBefore: "30d", caIds: dto.caIds },
      channels: [
        {
          name: `${dto.name}-email`,
          channelType: "email",
          config: {},
          recipients: [{ principalType: "user", principalId: seedData1.id }]
        }
      ]
    }
  });

describe("CA alert cleanup on CA deletion", async () => {
  let restoreLicense: () => void;
  let cleanupOrg: () => Promise<void>;
  let authToken = "";
  let projectId = "";

  beforeAll(async () => {
    restoreLicense = overrideLicenseFeatures({ maxCas: 100, maxInternalCas: 100 });
    const isolated = await createIsolatedOrgAndProject("ca-alert-cleanup");
    authToken = isolated.authToken;
    cleanupOrg = isolated.cleanup;
    projectId = await createActiveCertManagerProject(authToken);
  });

  afterAll(async () => {
    restoreLicense?.();
    await cleanupOrg?.();
  });

  test("deleting a CA deletes only the alerts it was the last remaining CA of", async () => {
    const caA = await createInternalRootCa({ projectId, authToken });
    const caB = await createInternalRootCa({ projectId, authToken });

    const onlyA = await createCaAlert({ authToken, name: "ca-cleanup-only-a", caIds: [caA] });
    const aAndB = await createCaAlert({ authToken, name: "ca-cleanup-a-and-b", caIds: [caA, caB] });

    await deleteInternalCa({ caId: caA, authToken });

    expect(
      (await getAlert({ alertId: onlyA.id, authToken }).raw()).statusCode,
      "an alert whose only CA was deleted is deleted"
    ).toBe(404);
    const kept = await getAlert({ alertId: aAndB.id, authToken });
    expect(kept.id, "an alert that still lists a live CA is kept").toBe(aAndB.id);

    await deleteInternalCa({ caId: caB, authToken });

    expect(
      (await getAlert({ alertId: aAndB.id, authToken }).raw()).statusCode,
      "once its last live CA is deleted, the alert is deleted too"
    ).toBe(404);
  });
});
