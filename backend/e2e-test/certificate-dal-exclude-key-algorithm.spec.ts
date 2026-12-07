import { randomUUID } from "node:crypto";

import { Knex } from "knex";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";
import { PQC_KEY_ALGORITHMS } from "@app/lib/crypto/pqc/pqc-utils";
import { certificateDALFactory } from "@app/services/certificate/certificate-dal";

import { createIsolatedOrgAndProject } from "./testUtils/fixtures";

declare const testDb: Knex;

const dal = certificateDALFactory(testDb as never);

const CERTS = {
  mlDsa: "ML-DSA-65",
  slhDsa: "SLH-DSA-SHA2-128s",
  rsa: "RSA_2048",
  ed25519: "Ed25519",
  unknown: null
} as const;

type TCertKey = keyof typeof CERTS;

const commonNameFor = (key: TCertKey) => `${key}.exclude-algorithm.test`;

describe("Certificate DAL excludeKeyAlgorithm filter", () => {
  let projectId: string;
  let cleanup: () => Promise<void>;

  const commonNames = async (filters: { keyAlgorithm?: string[]; excludeKeyAlgorithm?: string[] }) => {
    const rows = await dal.findWithPrivateKeyInfo({ projectId, ...filters });
    return rows.map((row) => row.commonName).sort();
  };

  beforeAll(async () => {
    const fixture = await createIsolatedOrgAndProject("cert-exclude-algorithm");
    projectId = fixture.projectId;
    cleanup = fixture.cleanup;

    const notBefore = new Date();
    const notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await testDb(TableName.Certificate).insert(
      (Object.entries(CERTS) as [TCertKey, string | null][]).map(([key, keyAlgorithm]) => ({
        projectId,
        status: "active",
        serialNumber: randomUUID().replaceAll("-", ""),
        friendlyName: commonNameFor(key),
        commonName: commonNameFor(key),
        notBefore,
        notAfter,
        keyAlgorithm,
        source: "discovered"
      }))
    );
  });

  afterAll(async () => {
    await testDb(TableName.Certificate).where({ projectId }).del();
    await cleanup();
  });

  test("leaves out the excluded algorithms and keeps certificates with no recorded algorithm", async () => {
    const expected = [commonNameFor("ed25519"), commonNameFor("rsa"), commonNameFor("unknown")].sort();

    expect(await commonNames({ excludeKeyAlgorithm: PQC_KEY_ALGORITHMS })).toEqual(expected);
    expect(await dal.countCertificatesInProject({ projectId, excludeKeyAlgorithm: PQC_KEY_ALGORITHMS })).toBe(3);
  });

  test("narrows a keyAlgorithm filter when both are sent", async () => {
    expect(await commonNames({ keyAlgorithm: [CERTS.rsa, CERTS.mlDsa], excludeKeyAlgorithm: [CERTS.mlDsa] })).toEqual([
      commonNameFor("rsa")
    ]);
  });
});
