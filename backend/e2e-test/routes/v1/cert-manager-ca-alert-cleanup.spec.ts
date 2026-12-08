import { seedData1 } from "@app/db/seed-data";

import { createAlert, getAlert } from "../../testUtils/alerts";
import { createActiveCertManagerProject, createInternalRootCa, deleteInternalCa } from "../../testUtils/cert-manager";
import { overrideLicenseFeatures } from "../../testUtils/license";
import { request } from "../../testUtils/request";

const createCaAlert = (dto: { name: string; caIds: string[] }) =>
  createAlert({
    authToken: jwtAuthToken,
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

const alertStatus = (alertId: string) =>
  request(
    { method: "GET", url: `/api/v1/alerts/${alertId}`, headers: { authorization: `Bearer ${jwtAuthToken}` } },
    (res) => res.statusCode
  );

describe("CA alert cleanup on CA deletion", async () => {
  let restoreLicense: () => void;
  beforeAll(() => {
    restoreLicense = overrideLicenseFeatures({ maxCas: 100, maxInternalCas: 100 });
  });
  afterAll(() => restoreLicense());

  test("deleting a CA deletes only the alerts it was the last remaining CA of", async () => {
    const projectId = await createActiveCertManagerProject(jwtAuthToken);
    const caA = await createInternalRootCa({ projectId, authToken: jwtAuthToken });
    const caB = await createInternalRootCa({ projectId, authToken: jwtAuthToken });

    const onlyA = await createCaAlert({ name: "ca-cleanup-only-a", caIds: [caA] });
    const aAndB = await createCaAlert({ name: "ca-cleanup-a-and-b", caIds: [caA, caB] });

    await deleteInternalCa({ caId: caA, authToken: jwtAuthToken });

    expect(await alertStatus(onlyA.id), "an alert whose only CA was deleted is deleted").toBe(404);
    const kept = await getAlert({ alertId: aAndB.id, authToken: jwtAuthToken });
    expect(kept.id, "an alert that still lists a live CA is kept").toBe(aAndB.id);

    await deleteInternalCa({ caId: caB, authToken: jwtAuthToken });

    expect(await alertStatus(aAndB.id), "once its last live CA is deleted, the alert is deleted too").toBe(404);
  });
});
