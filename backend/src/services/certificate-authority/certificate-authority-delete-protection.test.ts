import { describe, expect, test, vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";

import { CaStatus, CaType } from "./certificate-authority-enums";
import { deleteCaAndReleaseExternalKey } from "./certificate-authority-fns";
import { certificateAuthorityServiceFactory } from "./certificate-authority-service";

vi.mock("./certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./certificate-authority-fns")>()),
  deleteCaAndReleaseExternalKey: vi.fn(async () => ({}))
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CA_ID = "ca-1";
const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const actor = { org: { id: ORG_ID } } as never;

const updateCaById = vi.fn();

const buildService = (hasDeleteProtection: boolean) => {
  vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
  updateCaById.mockClear();
  const ca = {
    id: CA_ID,
    name: "root-ca",
    projectId: PROJECT_ID,
    status: CaStatus.ACTIVE,
    enableDirectIssuance: true,
    hasDeleteProtection,
    internalCa: { id: "internal-1" },
    externalCa: undefined
  };

  return certificateAuthorityServiceFactory({
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa: vi.fn(async () => ca),
      findByNameAndProjectIdWithAssociatedCa: vi.fn(async () => ca),
      findById: vi.fn(async () => ca),
      updateById: updateCaById,
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({}))
    },
    projectDAL: { findById: vi.fn(async () => ({ id: PROJECT_ID, orgId: ORG_ID })) },
    projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
    certificateProfileDAL: { findByCaId: vi.fn(async () => []) },
    usageMeteringService: { emit: vi.fn() }
  } as never);
};

describe("certificate authority delete protection", () => {
  test("refuses to delete a protected CA and deletes nothing", async () => {
    const service = buildService(true);

    await expect(service.deleteCertificateAuthority({ id: CA_ID, type: CaType.INTERNAL }, actor)).rejects.toThrow(
      BadRequestError
    );
    expect(deleteCaAndReleaseExternalKey).not.toHaveBeenCalled();
  });

  test("refuses to delete a protected CA by name and deletes nothing", async () => {
    const service = buildService(true);

    await expect(
      service.deprecatedDeleteCertificateAuthority(
        { caName: "root-ca", projectId: PROJECT_ID, type: CaType.INTERNAL },
        actor
      )
    ).rejects.toThrow("has delete protection enabled");
    expect(deleteCaAndReleaseExternalKey).not.toHaveBeenCalled();
  });

  test("deletes a CA without protection", async () => {
    const service = buildService(false);

    await service.deleteCertificateAuthority({ id: CA_ID, type: CaType.INTERNAL }, actor);

    expect(deleteCaAndReleaseExternalKey).toHaveBeenCalledTimes(1);
  });

  test("refuses to update an internal CA through another CA type and writes nothing", async () => {
    const service = buildService(false);

    await expect(
      service.updateCertificateAuthority({ id: CA_ID, type: CaType.ACME, hasDeleteProtection: true }, actor)
    ).rejects.toThrow("is not a certificate authority of type 'acme'");
    expect(updateCaById).not.toHaveBeenCalled();
  });
});
