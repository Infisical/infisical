import { recordDalQueries } from "@app/lib/knex/record-dal-queries.test-utils";

import { pkiCertificateInstallationDALFactory } from "./pki-certificate-installation-dal";

const PROJECT_ID = "3f2d7a4e-1b6c-4d8e-9a0f-5c7b2e1d4a6b";

const list = async (rows: unknown[]) => {
  const { db, queries } = recordDalQueries([rows]);
  const installations = await pkiCertificateInstallationDALFactory(db).findByProjectId(PROJECT_ID);
  return { installations, queries };
};

describe("findByProjectId", () => {
  test("names at most 10 certificates of each installation, latest seen first, then by name and ID", async () => {
    const { queries } = await list([]);

    expect(queries).toHaveLength(1);
    const names = /ARRAY\(\((.*?)\)\) as "certificateNames"/.exec(queries[0].sql)?.[1];
    expect(names).toMatch(
      /order by "pki_certificate_installation_certs"\."lastSeenAt" desc, "certificates"\."commonName" asc, "certificates"\."id" asc limit \?$/
    );
    expect(queries[0].bindings).toContain(10);
  });

  test("pages in one fixed order when a scan saw many installations at the same time", async () => {
    const { queries } = await list([]);

    expect(queries[0].sql).toMatch(
      /order by "pki_certificate_installations"\."lastSeenAt" desc, "pki_certificate_installations"\."id" asc limit \?$/
    );
  });

  test("counts the same links the names come from", async () => {
    const { queries } = await list([]);

    const count = /\(select count\(\*\) (from .*?)\)+::int as "certificatesCount"/.exec(queries[0].sql)?.[1];
    const names = /ARRAY\(\(select "certificates"\."commonName" (from .*?) order by/.exec(queries[0].sql)?.[1];
    expect(count).toBeDefined();
    expect(count).toBe(names);
  });

  test("takes the primary name from the first of the names", async () => {
    const { installations } = await list([
      { id: "alb", certificateNames: ["b.example.com", "a.example.com"], certificatesCount: 2 },
      { id: "empty", certificateNames: [], certificatesCount: 0 }
    ]);

    expect(installations.map(({ id, primaryCertName }) => ({ id, primaryCertName }))).toEqual([
      { id: "alb", primaryCertName: "b.example.com" },
      { id: "empty", primaryCertName: null }
    ]);
  });
});
