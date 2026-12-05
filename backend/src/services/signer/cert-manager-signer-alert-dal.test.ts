import { recordDalQueries } from "@app/lib/knex/record-dal-queries.test-utils";

import { certManagerSignerAlertDALFactory } from "./cert-manager-signer-alert-dal";

const PROJECT_ID = "3f2d7a4e-1b6c-4d8e-9a0f-5c7b2e1d4a6b";

const buildDAL = (firstQueryRows: unknown[] = []) => {
  const { db, queries } = recordDalQueries([firstQueryRows]);
  return { dal: certManagerSignerAlertDALFactory(db), queries };
};

const scope = {
  projectId: PROJECT_ID,
  alertBeforeInterval: "30 days",
  leadInterval: "1 day",
  asOf: new Date("2026-01-02T00:00:00Z"),
  delivered: [
    { targetId: "cert-fresh", lastDeliveredAt: new Date("2026-01-01T12:00:00Z"), deliveredOnEveryChannelSince: true },
    { targetId: "cert-stale", lastDeliveredAt: new Date("2025-12-01T00:00:00Z"), deliveredOnEveryChannelSince: false }
  ]
};

describe("cert manager signer alert DAL", () => {
  test("scans one row per certificate an active signer uses, naming every signer of it", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringSignerCertificates(scope);

    expect(queries).toHaveLength(2);
    const [{ sql, bindings }] = queries;
    expect(sql).toContain('group by "pki_signers"."certificateId"');
    expect(sql).toContain('array_agg("pki_signers".name order by "pki_signers".name) as "signerNames"');
    expect(sql).toContain('as "signers" on "signers"."certificateId" = "certificates"."id"');
    expect(sql).toContain('"pki_signers"."projectId" = ?');
    expect(sql).toContain('"pki_signers"."status" = ?');
    expect(sql).toContain('not "certificates"."status" = ?');
    expect(sql).toContain('"certificates".id::text <> ALL(?::text[])');
    expect(sql).toMatch(/order by "certificates"\."notAfter" asc limit \?$/);
    expect(bindings).toEqual(expect.arrayContaining([PROJECT_ID, "active", ["cert-fresh", "cert-stale"]]));
  });

  test("limits the scan, and the signers named for each certificate, to the filtered signers", async () => {
    const signerId = "9a7c5e3b-1d2f-4a6b-8c0e-7f9d1b3a5c2e";
    const { dal, queries } = buildDAL();

    await dal.findExpiringSignerCertificates({ ...scope, signerIds: [signerId] });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"pki_signers"."id" in (?) group by "pki_signers"."certificateId"');
    expect(bindings).toContain(signerId);
  });

  test("fills the rest of the run with certificates delivered on every channel, least recently first", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringSignerCertificates(scope);

    const { sql, bindings } = queries[1];
    expect(sql).toContain(
      'inner join unnest(?::text[], ?::timestamptz[]) as "lastDelivered"("targetId", "lastDeliveredAt") on "lastDelivered"."targetId" = "certificates".id::text'
    );
    expect(sql).toContain('order by "lastDelivered"."lastDeliveredAt" asc, "certificates"."notAfter" asc limit ?');
    expect(bindings).toEqual(expect.arrayContaining([["cert-stale"], ["2025-12-01T00:00:00.000Z"]]));
  });

  test("stops after the first query when no certificate was delivered on every channel outside the window", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringSignerCertificates({ ...scope, delivered: [scope.delivered[0]] });

    expect(queries).toHaveLength(1);
  });

  test("stops after the first query when it fills the cap", async () => {
    const { dal, queries } = buildDAL(Array.from({ length: 1000 }, (_, index) => ({ id: `cert-${index}` })));

    const certificates = await dal.findExpiringSignerCertificates(scope);

    expect(certificates).toHaveLength(1000);
    expect(queries).toHaveLength(1);
  });
});
