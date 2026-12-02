import { describe, expect, test, vi } from "vitest";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { InternalCaType } from "../certificate-authority-enums";
import { deleteCaAndReleaseExternalKey, rebuildCaCrlAfterChange } from "../certificate-authority-fns";
import { internalCertificateAuthorityServiceFactory } from "./internal-certificate-authority-service";

vi.mock("../certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../certificate-authority-fns")>()),
  rebuildCaCrlAfterChange: vi.fn(async () => ({ isRegenerated: true })),
  deleteCaAndReleaseExternalKey: vi.fn(async () => ({}))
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
