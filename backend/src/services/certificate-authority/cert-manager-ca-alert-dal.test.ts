import { recordDalQueries } from "@app/lib/knex/record-dal-queries.test-utils";

import { certManagerCaAlertDALFactory } from "./cert-manager-ca-alert-dal";

const PROJECT_ID = "3f2d7a4e-1b6c-4d8e-9a0f-5c7b2e1d4a6b";

const buildDAL = (firstQueryRows: unknown[] = []) => {
  const { db, queries } = recordDalQueries([firstQueryRows]);
  return { dal: certManagerCaAlertDALFactory(db), queries };
};

const scope = {
  projectId: PROJECT_ID,
  alertBeforeInterval: "30 days",
  leadInterval: "1 day",
  asOf: new Date("2026-01-02T00:00:00Z"),
  listDelivered: async () => [
    { targetId: "cert-fresh", lastDeliveredAt: new Date("2026-01-01T12:00:00Z"), deliveredOnEveryChannelSince: true },
    { targetId: "cert-stale", lastDeliveredAt: new Date("2025-12-01T00:00:00Z"), deliveredOnEveryChannelSince: false }
  ]
};

describe("cert manager CA alert DAL", () => {
  test("scans every internal CA in the project by its current certificate's expiry, whatever the CA's status", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringCas(scope);

    expect(queries).toHaveLength(1);
    const [{ sql, bindings }] = queries;
    expect(sql).toContain(
      'from "certificate_authorities" inner join "internal_certificate_authorities" on "internal_certificate_authorities"."caId" = "certificate_authorities"."id"'
    );
    expect(sql).toContain('"certificate_authorities"."projectId" = ?');
    expect(sql).toContain('"internal_certificate_authorities"."activeCaCertId" as "id"');
    expect(sql).not.toMatch(/"certificate_authorities"\."status" (in|=)/);
    expect(sql).toContain('"internal_certificate_authorities"."notAfter" > ?::timestamptz');
    expect(sql).toMatch(
      /order by "internal_certificate_authorities"\."notAfter" asc, "internal_certificate_authorities"\."activeCaCertId" asc limit \?$/
    );
    expect(sql).not.toContain('"certificates"');
    expect(bindings).toEqual(expect.arrayContaining([PROJECT_ID]));
  });

  test("limits the scan to the filtered CAs", async () => {
    const caId = "9a7c5e3b-1d2f-4a6b-8c0e-7f9d1b3a5c2e";
    const { dal, queries } = buildDAL();

    await dal.findExpiringCas({ ...scope, caIds: [caId] });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"certificate_authorities"."id" in (?)');
    expect(bindings).toContain(caId);
  });

  test("loads the chosen CAs by their current certificate, never-notified first, then outside the window", async () => {
    const { dal, queries } = buildDAL([{ id: "cert-fresh" }, { id: "cert-stale" }, { id: "cert-new" }]);

    await dal.findExpiringCas(scope);

    expect(queries).toHaveLength(2);
    const { sql, bindings } = queries[1];
    expect(sql).toContain('"internal_certificate_authorities"."activeCaCertId" as "certificateId"');
    expect(sql).toContain('"internal_certificate_authorities"."activeCaCertId" = ANY(?::uuid[])');
    expect(bindings).toEqual(expect.arrayContaining([["cert-new", "cert-stale"]]));
  });

  test("skips the row query when every due CA was delivered inside the window", async () => {
    const { dal, queries } = buildDAL([{ id: "cert-fresh" }]);

    const cas = await dal.findExpiringCas(scope);

    expect(cas).toEqual([]);
    expect(queries).toHaveLength(1);
  });
});
