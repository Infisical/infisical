import { CertificateSource } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { recordDalQueries } from "@app/lib/knex/record-dal-queries.test-utils";

import { certManagerCertificateAlertDALFactory } from "./cert-manager-certificate-alert-dal";

const PROJECT_ID = "3f2d7a4e-1b6c-4d8e-9a0f-5c7b2e1d4a6b";
const APPLICATION_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";

const FRESH = {
  targetId: "cert-fresh",
  lastDeliveredAt: new Date("2026-01-01T12:00:00Z"),
  deliveredOnEveryChannelSince: true
};
const STALE = {
  targetId: "cert-stale",
  lastDeliveredAt: new Date("2025-12-01T00:00:00Z"),
  deliveredOnEveryChannelSince: false
};

const buildDAL = (firstQueryRows: unknown[] = []) => {
  const { db, queries } = recordDalQueries([firstQueryRows]);
  return { dal: certManagerCertificateAlertDALFactory(db), queries };
};

describe("cert manager certificate alert DAL", () => {
  test("findExpiringCertificates only scans live certificates of the alert's application inside the window", async () => {
    const { dal, queries } = buildDAL();
    const asOf = new Date("2026-01-01T00:00:00Z");

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      applicationId: APPLICATION_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 hour",
      asOf,
      listDelivered: async () => []
    });

    expect(queries).toHaveLength(1);
    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"certificates"."projectId" = ?');
    expect(sql).toContain('"certificates"."applicationId" = ?');
    expect(sql).toContain('not "certificates"."status" = ?');
    expect(sql).toContain('"certificates"."renewedByCertificateId" is null');
    expect(sql).toContain('"certificates"."notAfter" > ?::timestamptz');
    expect(sql).toContain('"certificates"."notAfter" <= ?::timestamptz + ?::interval + ?::interval');
    expect(sql).toMatch(/order by "certificates"\."notAfter" asc, "certificates"\."id" asc limit \?$/);
    expect(bindings).toEqual(
      expect.arrayContaining([PROJECT_ID, APPLICATION_ID, "revoked", asOf, "30 days", "1 hour", 5000])
    );
  });

  test("findExpiringCertificates asks the delivery history only about the due certificates it read", async () => {
    const { db, queries } = recordDalQueries([[{ id: "cert-fresh" }, { id: "cert-stale" }, { id: "cert-new" }]]);
    const dal = certManagerCertificateAlertDALFactory(db);
    const asked: string[][] = [];

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-02T00:00:00Z"),
      listDelivered: async (ids) => {
        asked.push(ids);
        return [FRESH, STALE];
      }
    });

    expect(asked).toEqual([["cert-fresh", "cert-stale", "cert-new"]]);
    expect(queries).toHaveLength(2);
    expect(queries[1].sql).toContain('"certificates"."id" = ANY(?::uuid[])');
    expect(queries[1].bindings).toEqual(expect.arrayContaining([["cert-new", "cert-stale"]]));
  });

  test("findExpiringCertificates reads the next page after the last certificate of a full one", async () => {
    const { db, queries } = recordDalQueries([[{ id: "cert-1", notAfter: new Date("2026-01-05T00:00:00Z") }]]);
    const dal = certManagerCertificateAlertDALFactory(db);

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-02T00:00:00Z"),
      listDelivered: async () => [FRESH],
      pageSize: 1
    });

    expect(queries).toHaveLength(3);
    expect(queries[0].sql).not.toContain('("certificates"."notAfter", "certificates"."id") >');
    expect(queries[1].sql).toContain('("certificates"."notAfter", "certificates"."id") > (?::timestamptz, ?::uuid)');
    expect(queries[1].bindings).toEqual(expect.arrayContaining([new Date("2026-01-05T00:00:00Z"), "cert-1"]));
  });

  test("findExpiringCertificates stops paging once never-notified certificates fill the cap", async () => {
    const { db, queries } = recordDalQueries([Array.from({ length: 5000 }, (_, index) => ({ id: `cert-${index}` }))]);
    const dal = certManagerCertificateAlertDALFactory(db);

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-02T00:00:00Z"),
      listDelivered: async () => []
    });

    expect(queries).toHaveLength(2);
    expect((queries[1].bindings.find(Array.isArray) as string[]).length).toBe(1000);
  });

  test("findCertificatesByIds keeps event targets inside the alert's project and application", async () => {
    const { dal, queries } = buildDAL();

    await dal.findCertificatesByIds({
      projectId: PROJECT_ID,
      applicationId: APPLICATION_ID,
      certificateIds: ["cert-1", "cert-2"]
    });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"certificates"."projectId" = ?');
    expect(sql).toContain('"certificates"."applicationId" = ?');
    expect(sql).toContain('"certificates"."id" in (?, ?)');
    expect(bindings).toEqual(expect.arrayContaining([PROJECT_ID, APPLICATION_ID, "cert-1", "cert-2"]));
  });

  test("findApplicationById skips applications in a project pending deletion", async () => {
    const { dal, queries } = buildDAL();

    await dal.findApplicationById(APPLICATION_ID);

    expect(queries[0].sql).toContain('"projects"."deleteAfter" is null');
  });

  test("findApplicationNamesByIds scopes the lookup to the caller's org", async () => {
    const { dal, queries } = buildDAL();

    await dal.findApplicationNamesByIds([APPLICATION_ID], "org-1");

    expect(queries[0].sql).toContain('"projects"."orgId" = ?');
    expect(queries[0].bindings).toEqual(expect.arrayContaining([APPLICATION_ID, "org-1"]));
  });

  test("a project-wide scan filters by the application and profile lists instead of pinning one application", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      applicationIds: ["app-1", "app-2"],
      profileIds: ["prof-1"],
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-01T00:00:00Z"),
      listDelivered: async () => [STALE]
    });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"certificates"."projectId" = ?');
    expect(sql).not.toContain('"certificates"."applicationId" = ?');
    expect(sql).toContain('"certificates"."applicationId" in (?, ?)');
    expect(sql).toContain('"certificates"."profileId" in (?)');
    expect(bindings).toEqual(expect.arrayContaining(["app-1", "app-2", "prof-1"]));
  });

  test("findCertificatesByIds narrows a project-wide lookup by the application list", async () => {
    const { dal, queries } = buildDAL();

    await dal.findCertificatesByIds({ projectId: PROJECT_ID, applicationIds: ["app-1"], certificateIds: ["cert-1"] });

    expect(queries[0].sql).toContain(
      'where "certificates"."projectId" = ? and "certificates"."applicationId" in (?) and "certificates"."id" in (?)'
    );
    expect(queries[0].bindings).toEqual([PROJECT_ID, "app-1", "cert-1"]);
  });

  test("findCertificatesByIds narrows a project-wide lookup by the profile list", async () => {
    const { dal, queries } = buildDAL();

    await dal.findCertificatesByIds({ projectId: PROJECT_ID, profileIds: ["prof-1"], certificateIds: ["cert-1"] });

    expect(queries[0].sql).toContain('"certificates"."profileId" in (?)');
    expect(queries[0].sql).toContain('"certificates"."id" in (?)');
  });

  test("the source filter matches the listed sources, and issued also matches certificates with no source", async () => {
    const { dal, queries } = buildDAL();

    await dal.findCertificatesByIds({
      projectId: PROJECT_ID,
      sources: [CertificateSource.Imported],
      certificateIds: ["c"]
    });
    await dal.findCertificatesByIds({
      projectId: PROJECT_ID,
      sources: [CertificateSource.Issued, CertificateSource.Discovered],
      certificateIds: ["c"]
    });

    expect(queries[0].sql).toContain('("certificates"."source" in (?))');
    expect(queries[0].sql).not.toContain('"certificates"."source" is null');
    expect(queries[0].bindings).toEqual(expect.arrayContaining(["imported"]));
    expect(queries[1].sql).toContain('("certificates"."source" in (?, ?) or "certificates"."source" is null)');
  });

  test("application and profile id checks are scoped to the project", async () => {
    const { dal, queries } = buildDAL();

    await dal.findProjectApplicationIds(PROJECT_ID, ["app-1"]);
    await dal.findProjectProfileIds(PROJECT_ID, ["prof-1"]);

    expect(queries[0].sql).toContain('from "pki_applications" where "projectId" = ?');
    expect(queries[1].sql).toContain('from "pki_certificate_profiles" where "projectId" = ?');
    expect(queries.map((query) => query.bindings)).toEqual([
      expect.arrayContaining([PROJECT_ID, "app-1"]),
      expect.arrayContaining([PROJECT_ID, "prof-1"])
    ]);
  });
});
