import * as x509 from "@peculiar/x509";
import { describe, expect, test, vi } from "vitest";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { buildCertificateQuotaKey } from "@app/services/certificate-common/certificate-quota-key";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";
import { CertKeySource } from "@app/services/signer/signer-enums";

import { InternalCaType } from "../certificate-authority-enums";
import { deleteCaAndReleaseExternalKey, rebuildCaCrlAfterChange } from "../certificate-authority-fns";
import { internalCertificateAuthorityServiceFactory } from "./internal-certificate-authority-service";

vi.mock("../certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../certificate-authority-fns")>()),
  rebuildCaCrlAfterChange: vi.fn(async () => ({ isRegenerated: true })),
  deleteCaAndReleaseExternalKey: vi.fn(async () => ({}))
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({})
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CA_ID = "ca-1";
const PROJECT_ID = "project-1";
const STORED_CRL_VALIDITY_DAYS = 7;
const PRIMARY = { primary: true };

const buildService = ({
  caCrl = false,
  storedCrlValidityDays = STORED_CRL_VALIDITY_DAYS,
  notAfter = null as Date | null,
  hasDeleteProtection = false
} = {}) => {
  const calls: string[] = [];
  vi.mocked(rebuildCaCrlAfterChange).mockImplementation(async () => {
    calls.push("rebuild");
    return { isRegenerated: true };
  });

  const ca = {
    id: CA_ID,
    name: "root-ca",
    projectId: PROJECT_ID,
    enableDirectIssuance: true,
    hasDeleteProtection,
    internalCa: { id: "internal-1", crlValidityDays: storedCrlValidityDays, crlDistributionPointUrls: [], notAfter }
  };

  const findByIdWithAssociatedCa = vi.fn(async () => ca);
  const updateCaRow = vi.fn();

  const internalCertificateAuthorityDAL = {
    update: vi.fn(async () => {
      calls.push("store");
      return [];
    })
  };

  const service = internalCertificateAuthorityServiceFactory({
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa,
      primaryNode: vi.fn(() => PRIMARY),
      updateById: updateCaRow,
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) => {
        const result = await cb({});
        calls.push("commit");
        return result;
      }),
      countCasByOrgId: vi.fn(async () => 0),
      countInternalCasByOrgId: vi.fn(async () => 0)
    },
    internalCertificateAuthorityDAL,
    projectDAL: { findById: vi.fn(async () => ({ id: PROJECT_ID, orgId: "org-1" })) },
    projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
    certificateProfileDAL: { findByCaId: vi.fn(async () => []) },
    licenseService: new FakeLicenseService().setPlan("org-1", {
      caCrl,
      pkiOcsp: false,
      maxCas: null,
      maxInternalCas: null
    })
  } as never);

  return { service, calls, internalCertificateAuthorityDAL, findByIdWithAssociatedCa, updateCaRow };
};

describe("internal CA CRL validity", () => {
  test("refuses to change the validity on a plan without CRLs and stores nothing", async () => {
    const { service, calls } = buildService({ caCrl: false });

    await expect(service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 30 })).rejects.toBeInstanceOf(
      BadRequestError
    );
    expect(calls).toEqual([]);
  });

  test("accepts the stored validity resent on a plan without CRLs and does not rebuild", async () => {
    const { service, calls } = buildService({ caCrl: false });

    await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: STORED_CRL_VALIDITY_DAYS });

    expect(calls).toEqual(["store", "commit"]);
  });

  test("lets a plan without CRLs move a custom validity back to the default", async () => {
    const { service, calls } = buildService({ caCrl: false, storedCrlValidityDays: 30 });

    await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: STORED_CRL_VALIDITY_DAYS });

    expect(calls).toEqual(["store", "commit", "rebuild"]);
  });

  test("refuses a validity change on an expired CA and stores nothing", async () => {
    const { service, calls } = buildService({ caCrl: true, notAfter: new Date(Date.now() - 60_000) });

    await expect(service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 30 })).rejects.toThrow(
      "expired"
    );
    expect(calls).toEqual([]);
  });

  test("rebuilds the CRL after the new validity is committed", async () => {
    const { service, calls } = buildService({ caCrl: true });

    await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 1 });

    expect(calls).toEqual(["store", "commit", "rebuild"]);
  });

  test("returns a CRL warning when the CRL cannot be regenerated after the validity change", async () => {
    const { service } = buildService({ caCrl: true });
    const reason = "Failed to sign the CRL.";
    vi.mocked(rebuildCaCrlAfterChange).mockResolvedValueOnce({ isRegenerated: false, reason });

    const updatedCa = await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 1 });

    expect(updatedCa.crlWarning).toBe(reason);
  });

  test("returns no CRL warning when the validity is unchanged", async () => {
    const { service } = buildService({ caCrl: true });

    const updatedCa = await service.updateCaById({
      isInternal: true,
      caId: CA_ID,
      crlValidityDays: STORED_CRL_VALIDITY_DAYS
    });

    expect(updatedCa.crlWarning).toBeUndefined();
  });

  test("refuses to create a CA with a custom validity on a plan without CRLs", async () => {
    const { service } = buildService({ caCrl: false });

    await expect(
      service.createCa({
        isInternal: true,
        projectId: PROJECT_ID,
        type: InternalCaType.ROOT,
        commonName: "Root CA",
        organization: "",
        ou: "",
        country: "",
        province: "",
        locality: "",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        crlValidityDays: 30
      })
    ).rejects.toThrow("CRL validity");
  });

  test("refuses to create a root CA whose notAfter has already passed", async () => {
    const { service } = buildService({ caCrl: true });

    await expect(
      service.createCa({
        isInternal: true,
        projectId: PROJECT_ID,
        type: InternalCaType.ROOT,
        commonName: "Root CA",
        organization: "",
        ou: "",
        country: "",
        province: "",
        locality: "",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        notAfter: new Date(Date.now() - 60_000).toISOString()
      })
    ).rejects.toThrow("CA notAfter date");
  });

  test("refuses to create a root CA whose notAfter is before its notBefore", async () => {
    const { service } = buildService({ caCrl: true });

    await expect(
      service.createCa({
        isInternal: true,
        projectId: PROJECT_ID,
        type: InternalCaType.ROOT,
        commonName: "Root CA",
        organization: "",
        ou: "",
        country: "",
        province: "",
        locality: "",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        notBefore: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        notAfter: new Date(Date.now() + 86_400_000).toISOString()
      })
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe("internal CA delete protection", () => {
  const actor = { org: { id: "org-1" } } as never;

  test("refuses to delete a protected CA and deletes nothing", async () => {
    vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
    const { service, findByIdWithAssociatedCa } = buildService({ hasDeleteProtection: true });

    await expect(service.deleteCaById({ caId: CA_ID, actor })).rejects.toThrow(
      'Certificate authority "root-ca" has delete protection enabled'
    );
    expect(findByIdWithAssociatedCa).toHaveBeenCalledWith(CA_ID, PRIMARY);
    expect(deleteCaAndReleaseExternalKey).not.toHaveBeenCalled();
  });

  test("deletes a CA without protection", async () => {
    vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
    const { service } = buildService({ hasDeleteProtection: false });

    await service.deleteCaById({ caId: CA_ID, actor });

    expect(deleteCaAndReleaseExternalKey).toHaveBeenCalledTimes(1);
  });
});

describe("internal CA delete protection updates", () => {
  test("saves a protection-only change on the CA row", async () => {
    const { service, updateCaRow } = buildService();

    await service.updateCaById({ isInternal: true, caId: CA_ID, hasDeleteProtection: true });

    expect(updateCaRow).toHaveBeenCalledWith(
      CA_ID,
      expect.objectContaining({ hasDeleteProtection: true }),
      expect.anything()
    );
  });
});

describe("deprecated CA routes certificate quota", () => {
  const signing = { name: "ECDSA", hash: "SHA-256" };
  const allowAll = { getProjectPermission: async () => ({ assert: () => undefined, can: () => true }) };
  const ca = {
    id: CA_ID,
    projectId: PROJECT_ID,
    status: "active",
    enableDirectIssuance: true,
    internalCa: { id: "i-1", activeCaCertId: "cc-1", notAfter: null, keyAlgorithm: "ECDSA_P256" }
  };

  test.each([
    ["issueCertFromCa", "a.example.test", "b.example.test", "b.example.test"],
    ["issueCertFromCa", "a.example.test", "Alpha\tBeta", "Alpha09Beta"],
    ["issueCertFromCa", "a.example.test", "Alpha\t\tBeta", "Alpha0909Beta"],
    ["signCertFromCa", "a.example.test", "b.example.test", "a.example.test"],
    ["signCertFromCa", "Alpha\tBeta", "b.example.test", "Alpha09Beta"]
  ] as const)(
    "%s refuses a Free org at its certificate limit, keyed on the commonName it signs and stores (CSR %j, body %j)",
    async (method, csrCommonName, bodyCommonName, signedCommonName) => {
      const storedKey = buildCertificateQuotaKey({ commonName: signedCommonName, altNames: null });
      const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const caCert = await x509.X509CertificateGenerator.createSelfSigned({
        name: "CN=ca",
        notAfter: new Date(Date.now() + 86400000 * 3650),
        signingAlgorithm: signing,
        keys
      });
      const csr = await x509.Pkcs10CertificateRequestGenerator.create({
        name: [{ CN: [{ utf8String: csrCommonName }] }, { O: [{ utf8String: "Acme" }] }] as never,
        signingAlgorithm: signing,
        keys
      });
      const service = internalCertificateAuthorityServiceFactory({
        certificateAuthorityDAL: { findByIdWithAssociatedCa: async () => ca },
        certificateAuthorityCertDAL: { findById: async () => ({ encryptedCertificate: Buffer.from("x") }) },
        certificateAuthoritySecretDAL: { findOne: async () => ({ keySource: CertKeySource.AwsKms }) },
        certificateAuthorityCrlDAL: { findOne: async () => ({ id: "crl-1" }) },
        caKeySourceService: { buildSigner: async () => ({}) },
        kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "kms" },
        kmsKeyService: { decryptWithKmsKey: async () => async () => Buffer.from(caCert.rawData) },
        projectDAL: { findById: async () => ({ id: PROJECT_ID, orgId: "org-1" }) },
        projectPermissionService: allowAll,
        licenseService: new FakeLicenseService().setPlan("org-1", { maxCertificates: 5 }),
        certManagerService: {
          countActiveCertificateQuota: async () => ({ total: 5, wildcard: 0 }),
          isCertificateQuotaKeyActive: async (_orgId: string | undefined, quotaKey: string) => quotaKey !== storedKey,
          resolveRootOrgId: async () => "org-1"
        },
        keyStore: { getItem: async () => null, setItemWithExpiry: vi.fn(), deleteItem: vi.fn() }
      } as never);
      const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: "org-1", rootOrgId: "org-1" } };
      const dto = { caId: CA_ID, actor, commonName: bodyCommonName, enforceCertificateQuota: true };
      const csrField = method === "signCertFromCa" && { csr: csr.toString("pem") };
      await expect(service[method]({ ...dto, ...csrField } as never)).rejects.toThrow("plan limit reached");
    }
  );
});
