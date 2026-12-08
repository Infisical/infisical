import { recordAlertDalQueries } from "@app/services/alert/alert-dal.test-utils";

import { pkiAlertV2DALFactory } from "./pki-alert-v2-dal";

const PROJECT_ID = "3f2d7a4e-1b6c-4d8e-9a0f-5c7b2e1d4a6b";

const WINDOW_SQL = '"certificates"."notAfter" <= NOW() + ?::interval';

const buildDAL = () => {
  const { db, queries } = recordAlertDalQueries((sql) => (sql.startsWith("select count(*)") ? [{ count: "1" }] : []));
  return { dal: pkiAlertV2DALFactory(db), queries };
};

describe("pki alert v2 DAL findMatchingCertificates", () => {
  test("applies the alert window when a preview also gives alertBefore", async () => {
    const { dal, queries } = buildDAL();

    await dal.findMatchingCertificates(PROJECT_ID, [], { showPreview: true, alertBefore: "60 days" });

    const certificateQueries = queries.filter(({ sql }) => sql.includes('from "certificates"'));
    expect(certificateQueries).toHaveLength(2);
    certificateQueries.forEach(({ sql, bindings }) => {
      expect(sql).toContain(WINDOW_SQL);
      expect(bindings).toContain("60 days");
    });
  });

  test("lists every live certificate for a preview without alertBefore", async () => {
    const { dal, queries } = buildDAL();

    await dal.findMatchingCertificates(PROJECT_ID, [], { showPreview: true });

    const certificateQueries = queries.filter(({ sql }) => sql.includes('from "certificates"'));
    expect(certificateQueries).toHaveLength(2);
    certificateQueries.forEach(({ sql }) => {
      expect(sql).toContain('"certificates"."notAfter" > NOW()');
      expect(sql).not.toContain(WINDOW_SQL);
    });
  });
});
