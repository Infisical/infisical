import { recordAlertDalQueries } from "@app/services/alert/alert-dal.test-utils";

import { certManagerCaAlertDALFactory } from "./cert-manager-ca-alert-dal";

const PROJECT_ID = "3f2d7a4e-1b6c-4d8e-9a0f-5c7b2e1d4a6b";

const buildDAL = (firstQueryRows: unknown[] = []) => {
  const { db, queries } = recordAlertDalQueries([firstQueryRows]);
  return { dal: certManagerCaAlertDALFactory(db), queries };
};

const scope = {
  projectId: PROJECT_ID,
  alertBeforeInterval: "30 days",
  leadInterval: "1 day",
  asOf: new Date("2026-01-02T00:00:00Z"),
  alreadyAlerted: { alertId: "alert-1", channelIds: ["channel-1"], since: new Date("2026-01-01T00:00:00Z") }
};

describe("cert manager CA alert DAL", () => {
  test("scans every internal CA in the project by its certificate's expiry, whatever the CA's status", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringCas(scope);

    expect(queries).toHaveLength(2);
    const [{ sql, bindings }] = queries;
    expect(sql).toContain(
      'from "certificate_authorities" inner join "internal_certificate_authorities" on "internal_certificate_authorities"."caId" = "certificate_authorities"."id"'
    );
    expect(sql).toContain('"certificate_authorities"."projectId" = ?');
    expect(sql).toContain('"internal_certificate_authorities"."activeCaCertId" as "certificateId"');
    expect(sql).not.toMatch(/"certificate_authorities"\."status" (in|=)/);
    expect(sql).toContain('"internal_certificate_authorities"."notAfter" > ?::timestamptz');
    expect(sql).toContain(
      '"internal_certificate_authorities"."activeCaCertId"::text not in ((select "deliveredTgt"."targetId"'
    );
    expect(sql).toMatch(/order by "internal_certificate_authorities"\."notAfter" asc limit \?$/);
    expect(sql).not.toContain('"certificates"');
    expect(bindings).toEqual(expect.arrayContaining([PROJECT_ID, "alert-1"]));
  });

  test("limits the scan to the filtered CAs", async () => {
    const caId = "9a7c5e3b-1d2f-4a6b-8c0e-7f9d1b3a5c2e";
    const { dal, queries } = buildDAL();

    await dal.findExpiringCas({ ...scope, caIds: [caId] });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"certificate_authorities"."id" in (?)');
    expect(bindings).toContain(caId);
  });

  test("fills the rest of the run with CAs delivered on every channel, least recently first", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringCas(scope);

    const { sql, bindings } = queries[1];
    expect(sql).toContain('"lastDelivered"."targetId" = "internal_certificate_authorities"."activeCaCertId"::text');
    expect(sql).toContain(
      'order by "lastDelivered"."lastDeliveredAt" asc, "internal_certificate_authorities"."notAfter" asc limit ?'
    );
    expect(bindings).toEqual(expect.arrayContaining([scope.alreadyAlerted.since]));
  });

  test("stops after the first query when it fills the cap", async () => {
    const { dal, queries } = buildDAL(Array.from({ length: 1000 }, (_, index) => ({ id: `ca-${index}` })));

    const cas = await dal.findExpiringCas(scope);

    expect(cas).toHaveLength(1000);
    expect(queries).toHaveLength(1);
  });

  test("the sole-target alert lookup locks only this project's CA alerts, matching the CA ID lowercased", async () => {
    const caId = "9a7c5e3b-1d2f-4a6b-8c0e-7f9d1b3a5c2e";
    const { db, queries } = recordAlertDalQueries([[]]);
    const dal = certManagerCaAlertDALFactory(db);

    await dal.findAlertIdsTargetingOnlyCaForUpdate({ projectId: PROJECT_ID, caId: caId.toUpperCase() }, db as never);

    const [{ sql, bindings }] = queries;
    expect(sql).toContain("jsonb_array_elements_text(\"condition\"->'caIds')");
    expect(sql).toContain(
      'JOIN certificate_authorities AS live ON live."projectId" = ? AND live.id::text = lower(app.id)'
    );
    expect(sql).toMatch(/for update$/);
    expect(bindings).toEqual(["cert-manager.certificate-authority", PROJECT_ID, caId, PROJECT_ID, caId]);
  });
});
