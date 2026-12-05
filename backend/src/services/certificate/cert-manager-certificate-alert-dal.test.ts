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
      delivered: []
    });

    const [{ sql, bindings }] = queries;
    expect(sql).toContain('"certificates"."projectId" = ?');
    expect(sql).toContain('"certificates"."applicationId" = ?');
    expect(sql).toContain('not "certificates"."status" = ?');
    expect(sql).toContain('"certificates"."renewedByCertificateId" is null');
    expect(sql).toContain('"certificates"."notAfter" > ?::timestamptz');
    expect(sql).toContain('"certificates"."notAfter" <= ?::timestamptz + ?::interval + ?::interval');
    expect(sql).toContain('order by "certificates"."notAfter" asc');
    expect(bindings).toEqual(
      expect.arrayContaining([PROJECT_ID, APPLICATION_ID, "revoked", asOf, "30 days", "1 hour"])
    );
  });

  test("findExpiringCertificates skips certificates already delivered on every channel before the cap", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      applicationId: APPLICATION_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-02T00:00:00Z"),
      delivered: [FRESH, STALE]
    });

    expect(queries).toHaveLength(2);
    const [notFullyNotified, leastRecentlyNotified] = queries;
    expect(notFullyNotified.sql).toContain('"certificates".id::text <> ALL(?::text[])');
    expect(notFullyNotified.sql).toMatch(/order by "certificates"\."notAfter" asc limit \?$/);
    expect(notFullyNotified.bindings).toEqual(expect.arrayContaining([["cert-fresh", "cert-stale"], 1000]));
    expect(leastRecentlyNotified.sql).toContain(
      'inner join unnest(?::text[], ?::timestamptz[]) as "lastDelivered"("targetId", "lastDeliveredAt") on "lastDelivered"."targetId" = "certificates".id::text'
    );
    expect(leastRecentlyNotified.sql).toContain(
      'order by "lastDelivered"."lastDeliveredAt" asc, "certificates"."notAfter" asc limit ?'
    );
    expect(leastRecentlyNotified.bindings).toEqual(
      expect.arrayContaining([["cert-stale"], ["2025-12-01T00:00:00.000Z"]])
    );
  });

  test("findExpiringCertificates skips the second query when every delivered certificate is inside the window", async () => {
    const { dal, queries } = buildDAL();

    await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-02T00:00:00Z"),
      delivered: [FRESH]
    });

    expect(queries).toHaveLength(1);
  });

  test("findExpiringCertificates stops after the never-notified query when it fills the cap", async () => {
    const { dal, queries } = buildDAL(Array.from({ length: 1000 }, (_, index) => ({ id: `cert-${index}` })));

    const certificates = await dal.findExpiringCertificates({
      projectId: PROJECT_ID,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: new Date("2026-01-02T00:00:00Z"),
      delivered: [STALE]
    });

    expect(certificates).toHaveLength(1000);
    expect(queries).toHaveLength(1);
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
      delivered: [STALE]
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
