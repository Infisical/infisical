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
  listDelivered: async () => [
    { targetId: "cert-fresh", lastDeliveredAt: new Date("2026-01-01T12:00:00Z"), deliveredOnEveryChannelSince: true },
    { targetId: "cert-stale", lastDeliveredAt: new Date("2025-12-01T00:00:00Z"), deliveredOnEveryChannelSince: false }
  ]
};

describe("cert manager signer alert DAL", () => {
  test("scans one row per certificate an active signer uses, naming every signer of it", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringSignerCertificates(scope);

    expect(queries).toHaveLength(1);
    const [{ sql, bindings }] = queries;
    expect(sql).toContain('group by "pki_signers"."certificateId"');
    expect(sql).toContain('array_agg("pki_signers".name order by "pki_signers".name) as "signerNames"');
    expect(sql).toContain('as "signers" on "signers"."certificateId" = "certificates"."id"');
    expect(sql).toContain('"pki_signers"."projectId" = ?');
    expect(sql).toContain('"pki_signers"."status" = ?');
    expect(sql).toContain('not "certificates"."status" = ?');
    expect(sql).toMatch(/order by "certificates"\."notAfter" asc, "certificates"\."id" asc limit \?$/);
    expect(bindings).toEqual(expect.arrayContaining([PROJECT_ID, "active"]));
  });

  test("limits the scan, and the signers named for each certificate, to the filtered signers", async () => {
    const signerId = "9a7c5e3b-1d2f-4a6b-8c0e-7f9d1b3a5c2e";
    const { dal, queries } = buildDAL();

    await dal.findExpiringSignerCertificates({ ...scope, signerIds: [signerId] });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"pki_signers"."id" in (?) group by "pki_signers"."certificateId"');
    expect(bindings).toContain(signerId);
  });

  test("loads the chosen certificates with their signers, never-notified first, then outside the window", async () => {
    const { db, queries } = recordDalQueries([[{ id: "cert-fresh" }, { id: "cert-stale" }, { id: "cert-new" }]]);
    const dal = certManagerSignerAlertDALFactory(db);

    await dal.findExpiringSignerCertificates(scope);

    expect(queries).toHaveLength(2);
    const { sql, bindings } = queries[1];
    expect(sql).toContain('"signers"."signerNames"');
    expect(sql).toContain('"certificates"."id" = ANY(?::uuid[])');
    expect(bindings).toEqual(expect.arrayContaining([["cert-new", "cert-stale"]]));
  });

  test("skips the row query when every due certificate was delivered inside the window", async () => {
    const { db, queries } = recordDalQueries([[{ id: "cert-fresh" }]]);
    const dal = certManagerSignerAlertDALFactory(db);

    const certificates = await dal.findExpiringSignerCertificates(scope);

    expect(certificates).toEqual([]);
    expect(queries).toHaveLength(1);
  });
});
