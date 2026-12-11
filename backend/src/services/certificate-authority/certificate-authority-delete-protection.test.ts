import { describe, expect, test, vi } from "vitest";

import { PgSqlLock } from "@app/keystore/keystore";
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
const PRIMARY = { primary: true };
const findCaById = vi.fn();
const findCaByName = vi.fn();

const buildService = (hasDeleteProtection: boolean) => {
  vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
  updateCaById.mockClear();
  findCaById.mockReset();
  findCaByName.mockReset();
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
      findByIdWithAssociatedCa: findCaById.mockResolvedValue(ca),
      findByNameAndProjectIdWithAssociatedCa: findCaByName.mockResolvedValue(ca),
      primaryNode: vi.fn(() => PRIMARY),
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
    expect(findCaById).toHaveBeenCalledWith(CA_ID, PRIMARY);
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
    expect(findCaByName).toHaveBeenCalledWith("root-ca", PROJECT_ID, PRIMARY);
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

describe("listing internal certificate authorities", () => {
  test("returns the post-quantum external key id with the classical one", async () => {
    const service = certificateAuthorityServiceFactory({
      certificateAuthorityDAL: {
        findWithAssociatedCa: vi.fn(async () => [
          {
            id: CA_ID,
            name: "root-ca",
            projectId: PROJECT_ID,
            status: CaStatus.ACTIVE,
            enableDirectIssuance: true,
            hasDeleteProtection: false,
            internalCa: { id: "internal-1" }
          }
        ])
      },
      certificateAuthoritySecretDAL: {
        find: vi.fn(async () => [
          {
            caId: CA_ID,
            keySource: "hsm",
            externalKeyId: "classical-key-label",
            postQuantumExternalKeyId: "ml-dsa-key-label"
          }
        ])
      },
      projectPermissionService: {
        getProjectPermission: vi.fn(async () => ({ assert: vi.fn(), toAbility: () => ({ rules: [] }) }))
      }
    } as never);

    const [ca] = await service.listCertificateAuthoritiesByProjectId(
      { projectId: PROJECT_ID, type: CaType.INTERNAL },
      actor
    );

    expect(ca.configuration).toMatchObject({
      externalKeyId: "classical-key-label",
      postQuantumExternalKeyId: "ml-dsa-key-label"
    });
  });
});

describe("deleteCaAndReleaseExternalKey", () => {
  const TX = { raw: vi.fn(async () => undefined) };
  const run = async (deletedRows: unknown[], remainingCa: unknown = { id: CA_ID }, orphanedAlertIds: string[] = []) => {
    const actual = await vi.importActual<typeof import("./certificate-authority-fns")>("./certificate-authority-fns");
    const releaseKeys = vi.fn();
    const deleteCa = vi.fn(async () => deletedRows);
    const findAlertIdsTargetingOnlyCaForUpdate = vi.fn(async () => orphanedAlertIds);
    const deleteAlertsByIds = vi.fn(async () => orphanedAlertIds.length);
    const result = actual.deleteCaAndReleaseExternalKey({
      caId: CA_ID,
      caName: "root-ca",
      projectId: "project-1",
      certificateAuthorityDAL: {
        delete: deleteCa,
        findById: vi.fn(async () => remainingCa),
        primaryNode: vi.fn(() => PRIMARY),
        transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(TX))
      },
      certificateAuthoritySecretDAL: { findOne: vi.fn(async () => undefined), primaryNode: vi.fn() },
      caKeySourceService: { describeKey: vi.fn(async () => ({})), prepareKeyReleases: vi.fn(async () => releaseKeys) },
      certManagerCaAlertDAL: { findAlertIdsTargetingOnlyCaForUpdate },
      alertService: { deleteAlertsByIds }
    } as never);
    return { result, releaseKeys, deleteCa, findAlertIdsTargetingOnlyCaForUpdate, deleteAlertsByIds };
  };

  test("refuses when protection was turned on after the check, and keeps the key and the CA's alerts", async () => {
    const { result, releaseKeys, deleteCa, deleteAlertsByIds } = await run([]);

    await expect(result).rejects.toThrow('Certificate authority "root-ca" has delete protection enabled');
    expect(deleteCa).toHaveBeenCalledWith({ id: CA_ID, hasDeleteProtection: false }, TX);
    expect(releaseKeys).not.toHaveBeenCalled();
    expect(deleteAlertsByIds).not.toHaveBeenCalled();
  });

  test("reports a CA another request already deleted as not found and keeps the key", async () => {
    const { result, releaseKeys } = await run([], null);

    await expect(result).rejects.toThrow(`Certificate authority with ID '${CA_ID}' not found`);
    expect(releaseKeys).not.toHaveBeenCalled();
  });

  test("releases the key after the CA row is deleted", async () => {
    const { result, releaseKeys } = await run([{ id: CA_ID }]);

    await result;
    expect(releaseKeys).toHaveBeenCalledTimes(1);
  });

  test("deletes, in the delete transaction, the CA alerts this CA was the last live CA of", async () => {
    const { result, findAlertIdsTargetingOnlyCaForUpdate, deleteAlertsByIds } = await run([{ id: CA_ID }], undefined, [
      "alert-1"
    ]);

    await result;
    expect(TX.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.DeleteCertificateAuthority("project-1")
    ]);
    expect(findAlertIdsTargetingOnlyCaForUpdate).toHaveBeenCalledWith({ projectId: "project-1", caId: CA_ID }, TX);
    expect(deleteAlertsByIds).toHaveBeenCalledWith(["alert-1"], TX);
  });
});
